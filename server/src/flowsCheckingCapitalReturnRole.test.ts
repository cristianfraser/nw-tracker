/** Which money leaving an account can explain a bank credit as a capital return. Synthetic accounts in 1812, each case rolled back. */
import { describe, expect, it } from "vitest";
import { settleAutomaticMirrorPairs } from "./automaticMirrorSettle.js";
import { cartolaRowPurchaseKey } from "./bankRowFacts.js";
import { foldMovementInto } from "./checkingCartolaRestate.js";
import { loadCheckingExpenseRefunds, markCheckingExpenseRefund } from "./checkingExpenseRefunds.js";
import { clearAggregationCache } from "./cacheRegistry.js";
import { confirmCapitalReturn, undoCapitalReturn } from "./capitalReturnAnswers.js";
import { accountWithRoleOptional } from "./accountRoles.js";
import { listCheckingRoleAccountIds } from "./checkingCartolaLoaders.js";
import { db } from "./db.js";
import { movementFlowId } from "./flows/flowIdentity.js";
import { buildFlowsCheckingIncomePayload, loadCapitalReturnClaims } from "./flowsCheckingInflows.js";
import { classifyDepositsReconciliation } from "./flowsDepositsReconciliation.js";
import { buildCheckingGastosLinesForAccounts } from "./flowsCheckingGastos.js";
import { handReturnLinks } from "./handReturnLinks.js";
import { loadExpenseDepositLinksMap } from "./expenseDepositLinks.js";
import { listMovementBalanceCashAccountIds } from "./movementBalanceCashAccounts.js";
import { listMirrorPairCandidates, listRejectedMirrorPairs } from "./movementMirrorPairs.js";
import { rolledBack } from "./ingestReceiver.js";
import { upsertCheckingIncomeMovementOverride } from "./flowsCheckingIncomeOverrides.js";
import { convertMirrorPairs, rejectMirrorPairs, unrejectMirrorPairs } from "./movementMirrorConvert.js";
import { insertMovement, promoteSingleLegToTransfer } from "./movementWrites.js";
import { stateListingFactsOfFixtures } from "./test/dailyListingFacts.js";
import { APP_EVIDENCE } from "./flows/movementEvidence.js";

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

/** A cartola's line of `sign` × {@link AMOUNT}. */
function bankLine(accountId: number, day: string, text: string, sign: 1 | -1): number {
  const amount = sign * AMOUNT;
  const note = `import:cartola|${day.slice(0, 7)}|Principal|${text}|on:${day}|amt:${amount}|idx:${++seq}`;
  const id = insertMovement({ accountId, amount, currency: "clp", occurredOn: day, note, evidence: APP_EVIDENCE });
  stateListingFactsOfFixtures();
  return id;
}
/** A credit from a company no broker's identity names: the text the filter reads as a possible fund wire. */
const credit = (accountId: number, day: string, text = "0777777777 Transf."): number => bankLine(accountId, day, text, 1);
const OWNER_RUT = "111111111";
const CONTACT_RUT = "222222222";
function knowOwner(): void {
  db.prepare(`DELETE FROM owner_identity`).run();
  db.prepare(`INSERT INTO owner_identity (kind, value) VALUES ('rut', ?)`).run(OWNER_RUT);
  clearAggregationCache();
}
const purchase = (accountId: number, day: string): number =>
  insertMovement({ accountId, amount: -AMOUNT, currency: "clp", occurredOn: day, note: `import:mach-mail|${day} 10:00|Compra en COMERCIO INVENTADO`, evidence: APP_EVIDENCE });
const withdrawal = (accountId: number, day: string, flowKind: string | null = null): number =>
  insertMovement({ accountId, amount: -AMOUNT, currency: "clp", occurredOn: day, note: "vitest capital return", unitsDelta: -3.5, flowKind, evidence: APP_EVIDENCE });
/** The install's Buda wallet, or a new one. */
function budaWallet(): number {
  const existing = accountWithRoleOptional("buda_wallet");
  if (existing != null) return existing;
  const group = db.prepare(`SELECT id FROM asset_groups WHERE slug = 'brokerage_crypto__buda_clp'`).pluck().get();
  const key = "import:buda|key=buda_clp";
  return Number(db.prepare(`INSERT INTO accounts (asset_group_id, name, notes, import_key) VALUES (?, 'Vitest Buda', ?, ?)`).run(group, key, key).lastInsertRowid);
}
function walletRow(accountId: number, day: string, kind: "retiro" | "buy"): number {
  const id = insertMovement({ accountId, amount: -AMOUNT, currency: "clp", occurredOn: day, note: "vitest capital return", evidence: APP_EVIDENCE });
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
    promoteSingleLegToTransfer(id, { fromAccountId: fund, toAccountId: bank, note: "vitest capital return", evidence: "kept", unitsDelta: -3.5, occurredOn: null });
    expect(verdict(credit(bank, "1812-03-09"))).toBe("income");
    expect([...loadCapitalReturnClaims().outflowKeys].filter((k) => k.startsWith(`${fund}|`))).toEqual([]);
  }));

  it("is the credit a deposit link names, though another credit is nearer and neither text says a fund", world(({ bank, fund }) => {
    const id = withdrawal(fund, "1812-03-03");
    const own = credit(bank, "1812-04-28", `0${CONTACT_RUT} Transf. PERSONA INVENTADA`);
    const near = credit(bank, "1812-03-04");
    db.prepare(
      `INSERT INTO flow_links (flow_id, portion, piece_seq, kind, counterpart_flow_id, account_id, payment_clp, amortization_clp, link_source)
       VALUES (?, 'gastos', 0, 'funded_deposit', ?, ?, ?, 0, 'manual')`
    ).run(movementFlowId(id), movementFlowId(own), bank, AMOUNT);
    expect([own, near].map(verdict)).toEqual(["net_worth_capital_return", "income"]);
    expect(redemptions(fund)).toEqual(["linked"]);
  }));

  it("is every credit the links name: one withdrawal the bank paid in parts", world(({ bank, fund }) => {
    const double = insertMovement({ accountId: fund, amount: -2 * AMOUNT, currency: "clp", occurredOn: "1812-03-10", note: "vitest capital return", unitsDelta: -7, evidence: APP_EVIDENCE });
    const parts = [credit(bank, "1812-03-11"), credit(bank, "1812-03-11")];
    withdrawal(fund, "1812-03-10");
    for (const id of parts) {
      db.prepare(
        `INSERT INTO flow_links (flow_id, portion, piece_seq, kind, counterpart_flow_id, account_id, payment_clp, amortization_clp, link_source)
         VALUES (?, 'gastos', 0, 'funded_deposit', ?, ?, ?, 0, 'manual')`
      ).run(movementFlowId(double), movementFlowId(id), bank, AMOUNT);
    }
    expect(parts.map(verdict)).toEqual(["net_worth_capital_return", "net_worth_capital_return"]);
    expect(redemptions(fund).sort()).toEqual(["linked", "unlinked_no_checking_source"]);
  }));

  it("is another investment's deposit when the link says so: no bank credit is missing", world(({ bank, fund }) => {
    const id = withdrawal(fund, "1812-03-10");
    const other = account("cash_eqs__fondo_reserva");
    const deposit = insertMovement({ accountId: other, amount: AMOUNT, currency: "clp", occurredOn: "1812-04-20", note: "vitest capital return", unitsDelta: 3.5, evidence: APP_EVIDENCE });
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

describe("a credit whose sender the bank prints", () => {
  it("is income when a known contact sent it, whatever own money of its pesos moved on those days", world(({ bank, fund }) => {
    knowOwner();
    const text = `0${CONTACT_RUT} Transf. CONTACTO INVENT`;
    db.prepare(`INSERT INTO vendor_catalog (match_kind, pattern, display, source) VALUES ('rut', ?, 'Contacto Inventado', 'user')`).run(CONTACT_RUT);
    const alone = credit(bank, "1812-01-10", text);
    const other = account("cash_eqs__cuenta_corriente");
    const afp = account("retirement_afp_afc__afp");
    db.prepare(`UPDATE accounts SET fund_series_key = 'afp_uno_cuota_a' WHERE id = ?`).run(afp);
    bankLine(other, "1812-03-09", "Transf. Internet a otro Bancos", -1);
    insertMovement({ accountId: account("cash_eqs__cuenta_ahorro_vivienda"), amount: -AMOUNT, currency: "clp", occurredOn: "1812-03-31", note: "vitest capital return", evidence: APP_EVIDENCE });
    withdrawal(fund, "1812-03-10");
    withdrawal(afp, "1812-03-10");
    const beside = credit(bank, "1812-03-10", text);
    const income = buildFlowsCheckingIncomePayload();
    const line = (id: number) => income.lines.find((l) => l.movement_id === id);
    expect(line(beside)).toEqual({ ...line(alone), movement_id: beside, received_on: "1812-03-10" });
    expect([alone, beside].map((id) => income.income_kind_by_movement_id[id])).toEqual([undefined, undefined]);
    expect([...redemptions(fund), ...redemptions(afp)]).not.toContain("linked");
  }));

  it("is income from any person who is not the owner, and is searched for when the owner sent it", world(({ bank, fund }) => {
    withdrawal(fund, "1812-03-10");
    const [theirs, own] = [CONTACT_RUT, OWNER_RUT].map((rut) => credit(bank, "1812-03-11", `0${rut} Transf.`));
    knowOwner();
    expect([theirs, own].map((id) => verdict(id!))).toEqual(["income", "net_worth_capital_return"]);
  }));

  it("is known to be a contact's while nothing says who the owner is", world(({ bank, fund }) => {
    db.prepare(`DELETE FROM owner_identity`).run();
    db.prepare(`DELETE FROM bank_transfer_notices`).run();
    withdrawal(fund, "1812-03-10");
    const id = credit(bank, "1812-03-11", `0${CONTACT_RUT} Transf.`);
    clearAggregationCache();
    expect(verdict(id)).toBe("net_worth_capital_return");
    db.prepare(`INSERT INTO vendor_catalog (match_kind, pattern, display, source) VALUES ('rut', ?, 'Contacto Inventado', 'user')`).run(CONTACT_RUT);
    clearAggregationCache();
    expect(verdict(id)).toBe("income");
  }));
});

describe("an own transfer between two checking accounts", () => {
  it("is income while only one line says so, and in no list once it is recorded as one", world(({ bank }) => {
    knowOwner();
    const other = account("cash_eqs__cuenta_corriente");
    const out = bankLine(other, "1812-03-10", "Transf. Internet a otro Bancos", -1);
    const inn = credit(bank, "1812-03-10", `0${OWNER_RUT} Transf.`);
    expect(verdict(inn)).toBe("income");
    const { converted } = convertMirrorPairs([{ out_movement_id: out, in_movement_id: inn }]);
    expect(converted).toHaveLength(1);
    expect([out, inn].map(verdict)).toEqual([null, null]);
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
    const double = insertMovement({ accountId: fund, amount: -2 * AMOUNT, currency: "clp", occurredOn: "1812-03-10", note: "vitest capital return", unitsDelta: -7, evidence: APP_EVIDENCE });
    const parts = [credit(bank, "1812-03-11"), credit(bank, "1812-03-11")];
    const taken = () => parts.map((id) => loadCapitalReturnClaims().byCredit.get(id));
    const whole = `${fund}|flow:${movementFlowId(double)}`;
    expect(taken()).toEqual([whole, whole]);
    // One part is now a withdrawal by itself, and the two are still one in parts: a person says which.
    withdrawal(fund, "1812-03-10");
    expect(taken()).toEqual([undefined, undefined]);
    expect(parts.map(verdict)).toEqual(["income", "income"]);
    expect(redemptions(fund)).toEqual(["unlinked_for_person", "unlinked_for_person"]);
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
    insertMovement({ accountId: savings, amount: -AMOUNT, currency: "clp", occurredOn: "1812-03-31", note: "vitest capital return", evidence: APP_EVIDENCE });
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

/** What the page offers for the outgoing movement, as movement ids. */
function offersOf(movementId: number): number[][] {
  const page = classifyDepositsReconciliation();
  return [...page.redemptions, ...page.sent_back_wires].filter((r) => r.movement_id === movementId).flatMap((r) => r.offers.map((set) => set.map((c) => c.movement_id)));
}
const refusal = (fn: () => unknown) => expect(fn).toThrow(expect.objectContaining({ status: 409 }));
const wireToFund = (accountId: number, day: string) => bankLine(accountId, day, "0111111111 Transf a FINTUAL ADMINISTRADORA G", -1);
const spendingOf = (movementId: number) => buildCheckingGastosLinesForAccounts(listMovementBalanceCashAccountIds(), {}).filter((l) => l.statement_line_id === movementId).length;

describe("a wire to a fund the bank may have sent back", () => {
  it("leaves its credits income and offers each, until a person says which", world(({ bank, fund }) => {
    const wire = wireToFund(bank, "1812-03-10");
    const [first, second] = ["1812-03-11", "1812-03-12"].map((day) => credit(bank, day, "ABONO TRANSFERENCIA ELECTRONICA")) as [number, number];
    // The bank gives it back to the account it left, within two weeks.
    const elsewhere = credit(account("cash_eqs__cuenta_corriente"), "1812-03-10", "ABONO TRANSFERENCIA ELECTRONICA");
    credit(bank, "1812-03-25", "ABONO TRANSFERENCIA ELECTRONICA");
    expect([first, second].map(verdict)).toEqual(["income", "income"]);
    expect(offersOf(wire)).toEqual([[first], [second]]);
    refusal(() => confirmCapitalReturn(wire, [first, second]));

    expect(confirmCapitalReturn(wire, [second])).toEqual({ linked: 1 });
    expect([first, second].map(verdict)).toEqual(["income", "net_worth_capital_return"]);
    expect(offersOf(wire)).toEqual([]);
    const page = classifyDepositsReconciliation();
    expect(page.sent_back_wires.find((r) => r.movement_id === wire)?.confirmed.map((c) => c.movement_id)).toEqual([second]);
    expect(page.broker_lines.map((l) => l.movement_id)).not.toContain(wire);
    refusal(() => confirmCapitalReturn(wire, [first]));
    // A deposit of its pesos is another wire's: this one came back.
    const deposit = insertMovement({ accountId: fund, amount: AMOUNT, currency: "clp", occurredOn: "1812-03-10", note: "vitest capital return", unitsDelta: 3.5, evidence: APP_EVIDENCE });
    clearAggregationCache();
    expect(spendingOf(wire)).toBe(0);

    expect(undoCapitalReturn(wire)).toEqual({ removed: 1 });
    clearAggregationCache();
    // The credit elsewhere may be this wire's too: a person's to say while it is on file.
    expect(spendingOf(wire)).toBe(0);
    db.prepare(`DELETE FROM movements WHERE id = ?`).run(elsewhere);
    clearAggregationCache();
    expect(spendingOf(wire)).toBe(1);
    db.prepare(`DELETE FROM movements WHERE id = ?`).run(deposit);
    clearAggregationCache();
    expect(verdict(second)).toBe("income");
    expect(offersOf(wire)).toEqual([[first], [second]]);
    refusal(() => undoCapitalReturn(wire));
  }));

  it("offers nothing once the wire funded a deposit, or a person said it is not that credit", world(({ bank, fund }) => {
    const wire = wireToFund(bank, "1812-03-10");
    const back = credit(bank, "1812-03-11", "ABONO TRANSFERENCIA ELECTRONICA");
    rejectMirrorPairs([{ out_movement_id: wire, in_movement_id: back }]);
    expect(offersOf(wire)).toEqual([]);
    expect(listRejectedMirrorPairs().some((p) => p.out.movement_id === wire && p.in.movement_id === back)).toBe(true);
    unrejectMirrorPairs([{ out_movement_id: wire, in_movement_id: back }]);
    expect(offersOf(wire)).toEqual([[back]]);
    const deposit = insertMovement({ accountId: fund, amount: AMOUNT, currency: "clp", occurredOn: "1812-03-10", note: "vitest capital return", unitsDelta: 3.5, evidence: APP_EVIDENCE });
    db.prepare(
      `INSERT INTO flow_links (flow_id, portion, piece_seq, kind, counterpart_flow_id, account_id, payment_clp, amortization_clp, link_source)
       VALUES (?, 'gastos', 0, 'funded_deposit', ?, ?, ?, 0, 'manual')`
    ).run(movementFlowId(wire), movementFlowId(deposit), fund, AMOUNT);
    expect(offersOf(wire)).toEqual([]);
    refusal(() => undoCapitalReturn(wire));
  }));
});

describe("a credit a person says is a withdrawal's money", () => {
  it("may come weeks later, and stays a link the nightly pairing leaves alone", world(({ bank, fund }) => {
    const out = withdrawal(fund, "1812-03-10");
    const late = credit(bank, "1812-04-08");
    credit(bank, "1812-04-11");
    expect(verdict(late)).toBe("income");
    expect(offersOf(out)).toEqual([[late]]);
    expect(redemptions(fund)).toEqual(["unlinked_for_person"]);
    confirmCapitalReturn(out, [late]);
    expect(verdict(late)).toBe("net_worth_capital_return");
    expect(redemptions(fund)).toEqual(["linked"]);

    const rows = db.prepare(`SELECT * FROM movements WHERE id IN (?, ?) ORDER BY id`);
    const before = rows.all(out, late);
    settleAutomaticMirrorPairs();
    expect(rows.all(out, late)).toEqual(before);
    expect(handReturnLinks().filter((l) => l.withdrawal_movement_id === out)).toHaveLength(1);
    // The readers keyed by purchase leave the link out: a withdrawal is no purchase.
    expect([...loadExpenseDepositLinksMap().keys()]).not.toContain(null);
    undoCapitalReturn(out);
    expect([verdict(late), redemptions(fund)]).toEqual(["income", ["unlinked_for_person"]]);
  }));

  it("stays a link when both sides are a day apart, where the pairing by itself would make one transfer", world(({ bank, fund }) => {
    const out = withdrawal(fund, "1812-03-10");
    const near = credit(bank, "1812-03-11");
    db.prepare(
      `INSERT INTO flow_links (flow_id, kind, counterpart_flow_id, account_id, payment_clp, amortization_clp, link_source) VALUES (?, 'funded_deposit', ?, ?, ?, 0, 'manual')`
    ).run(movementFlowId(out), movementFlowId(near), bank, AMOUNT);
    settleAutomaticMirrorPairs();
    expect(db.prepare(`SELECT account_id FROM movements WHERE id IN (?, ?)`).pluck().all(out, near).sort()).toEqual([fund, bank].sort());
    expect(listMirrorPairCandidates().flatMap((p) => [p.out.movement_id, p.in.movement_id])).not.toContain(out);
  }));

  it("is offered no more once a person says it is not, weeks apart as it is", world(({ bank, fund }) => {
    const out = withdrawal(fund, "1812-03-10");
    const late = credit(bank, "1812-04-08");
    rejectMirrorPairs([{ out_movement_id: out, in_movement_id: late }]);
    expect(offersOf(out)).toEqual([]);
    expect(redemptions(fund)).not.toContain("unlinked_for_person");
  }));

  it("stays the withdrawal's when the bank's row folds into another of the same money", world(({ bank, fund }) => {
    const out = withdrawal(fund, "1812-03-10");
    const late = credit(bank, "1812-04-08");
    confirmCapitalReturn(out, [late]);
    const again = credit(bank, "1812-04-08");
    foldMovementInto(late, again, bank, db, cartolaRowPurchaseKey(again, bank)!);
    clearAggregationCache();
    expect(handReturnLinks().filter((l) => l.withdrawal_movement_id === out).map((l) => l.credit_movement_id)).toEqual([again]);
    expect(verdict(again)).toBe("net_worth_capital_return");
  }));

  it("is no refund too: the mark is refused, and one on file counts nothing while it is linked", world(({ bank, fund }) => {
    const out = withdrawal(fund, "1812-03-10");
    const late = credit(bank, "1812-04-08");
    confirmCapitalReturn(out, [late]);
    refusal(() => markCheckingExpenseRefund(late));
    db.prepare(`INSERT INTO flow_refunds (flow_id, category_id) SELECT flow_id, (SELECT MIN(id) FROM cc_expense_categories) FROM movements WHERE id = ?`).run(late);
    clearAggregationCache();
    expect(loadCheckingExpenseRefunds().find((r) => r.movement_id === late)).toBeUndefined();
    expect(verdict(late)).toBe("net_worth_capital_return");
    undoCapitalReturn(out);
    clearAggregationCache();
    expect(loadCheckingExpenseRefunds().find((r) => r.movement_id === late)?.amount_clp).toBe(AMOUNT);
  }));

  it("may be several, one wire in parts of one day", world(({ bank, fund }) => {
    const double = insertMovement({ accountId: fund, amount: -2 * AMOUNT, currency: "clp", occurredOn: "1812-03-10", note: "vitest capital return", unitsDelta: -7, evidence: APP_EVIDENCE });
    const parts = [credit(bank, "1812-04-02"), credit(bank, "1812-04-02")];
    credit(bank, "1812-04-03");
    expect(offersOf(double)).toEqual([parts]);
    refusal(() => confirmCapitalReturn(double, parts.slice(0, 1)));
    expect(confirmCapitalReturn(double, [...parts].reverse())).toEqual({ linked: 2 });
    expect(parts.map(verdict)).toEqual(["net_worth_capital_return", "net_worth_capital_return"]);
    expect(undoCapitalReturn(double)).toEqual({ removed: 2 });
    expect(parts.map(verdict)).toEqual(["income", "income"]);
  }));

  it("is never one that has another explanation", world(({ bank, fund }) => {
    knowOwner();
    const out = withdrawal(fund, "1812-03-10");
    const filed = credit(bank, "1812-04-02");
    upsertCheckingIncomeMovementOverride(filed, { force_include: true });
    credit(bank, "1812-04-03", `0${CONTACT_RUT} Transf. PERSONA INVENTADA`);
    expect(offersOf(out)).toEqual([]);
    refusal(() => confirmCapitalReturn(out, [filed]));
  }));
});
