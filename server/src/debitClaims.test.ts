import { describe, expect, it } from "vitest";
import { settleAutomaticMirrorPairs } from "./automaticMirrorSettle.js";
import { clearAggregationCache } from "./cacheRegistry.js";
import { db } from "./db.js";
import { syncExpenseLinksNow } from "./expenseAssignmentWrites.js";
import { getCcExpenseCategoryBySlug } from "./ccExpenseCategories.js";
import { claimDebit } from "./flows/debitClaims.js";
import { ensureFlowForKey, movementFlowId } from "./flows/flowIdentity.js";
import { cardPaymentDebitConflict } from "./flows/mirrorLegFlows.js";
import { checkingWithdrawalFundsInvestmentCapital, checkingWithdrawalMayAutoMatchDeposit, isExcludedCheckingWithdrawal } from "./checkingDescriptionPredicates.js";
import { checkingGastosMovementPurchaseKey } from "./flowsCheckingGastos.js";
import { gastosShareOfLine } from "./flowsExpensesGastos.js";
import { buildFlowsExpenseLines, loadFinalizedCheckingGastosLinesReadOnly } from "./flowsExpenses.js";
import { loadDepositMatchCandidates } from "./checkingCartolaLoaders.js";
import { markOutsideDeposits, unmarkOutsideDeposits } from "./flowsCheckingIncomeOverrides.js";
import { classifyDepositsReconciliation } from "./flowsDepositsReconciliation.js";
import { unlinkHandDeposit } from "./handDepositLinks.js";
import { rolledBack } from "./ingestReceiver.js";
import { convertMirrorPairs, MirrorPairConflictError } from "./movementMirrorConvert.js";
import { listMirrorPairCandidates } from "./movementMirrorPairs.js";
import { insertMovement } from "./movementWrites.js";
import { stateListingFactsOfFixtures } from "./test/dailyListingFacts.js";
import { APP_EVIDENCE } from "./flows/movementEvidence.js";

/** Synthetic accounts in 2098, each case in a rolled-back transaction. */
const X = 73_219;
let seq = 0;
function account(groupSlug: string): number {
  const key = `import:panel|vitest-debit-claims-${++seq}`;
  const group = db.prepare(`SELECT id FROM asset_groups WHERE slug = ?`).pluck().get(groupSlug);
  return Number(db.prepare(`INSERT INTO accounts (asset_group_id, name, notes, import_key) VALUES (?, ?, ?, ?)`).run(group, `vitest-debit-claims-${seq}`, key, key).lastInsertRowid);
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
/** A transfer to somebody by name: a text the matcher pairs with no deposit by itself. */
const NAMED = "Transf a Persona Sintetica";
const debit = (accountId: number, day: string, amount: number, text = "Transf. Internet a otro Bancos"): number => {
  const note = `import:cartola|${day.slice(0, 7)}|401|${text}|on:${day}|amt:${-amount}|idx:${++seq}`;
  const id = Number(db.prepare(`INSERT INTO movements (account_id, amount_minor, currency, occurred_on, note) VALUES (?, ?, 'clp', ?, ?)`).run(accountId, -amount, day, note).lastInsertRowid);
  stateListingFactsOfFixtures();
  ensureFlowForKey(checkingGastosMovementPurchaseKey(id));
  return id;
};
const deposit = (accountId: number, day: string, amount: number): number =>
  Number(db.prepare(`INSERT INTO movements (account_id, amount_minor, currency, occurred_on, note, flow_kind) VALUES (?, ?, 'clp', ?, 'vitest debit claims', 'deposit')`).run(accountId, amount, day).lastInsertRowid);
const fileUnder = (out: number, slug: string) =>
  db
    .prepare(`INSERT OR REPLACE INTO flow_categories (flow_id, portion, piece_seq, account_id, category_id, set_by) SELECT flow_id, 'gastos', -1, account_id, ?, 'person' FROM movements WHERE id = ?`)
    .run(getCcExpenseCategoryBySlug(slug)!.id, out);
/** A link as the one-off scripts wrote a person's: on the deposit portion, the debit filed under «deposits» on the other. */
const link = (out: number, inn: number, amount: number, source: "auto" | "manual" = "manual", portion: "gastos" | "deposit" = "deposit") => {
  const accountId = db.prepare(`SELECT account_id FROM movements WHERE id = ?`).pluck().get(out);
  db.prepare(
    `INSERT INTO flow_links (flow_id, portion, piece_seq, kind, counterpart_flow_id, account_id, payment_clp, amortization_clp, link_source)
     VALUES (?, ?, -1, 'funded_deposit', ?, ?, ?, ?, ?)`
  ).run(movementFlowId(out), portion, movementFlowId(inn), accountId, amount, amount, source);
  if (source === "manual") {
    db.prepare(`INSERT OR IGNORE INTO flow_categories (flow_id, portion, piece_seq, account_id, category_id, set_by) VALUES (?, 'gastos', -1, ?, ?, 'person')`).run(movementFlowId(out), accountId, getCcExpenseCategoryBySlug("deposits")!.id);
  }
};
const linksOf = (out: number) =>
  db
    .prepare(`SELECT m.id AS deposit, l.payment_clp AS pesos, l.link_source AS source FROM flow_links l JOIN movements m ON m.flow_id = l.counterpart_flow_id WHERE l.kind = 'funded_deposit' AND l.flow_id = ? ORDER BY m.id`)
    .all(movementFlowId(out));

/** A credit a person linked to two debits, a third debit filed as a deposit and linked to none, and a later credit of one debit's pesos. */
const twoFundOne = (w: World) => {
  const [first, second, spare] = [debit(w.bank, "2098-09-29", X), debit(w.bank, "2098-11-01", X), debit(w.bank, "2098-10-02", X)];
  db.prepare(`INSERT INTO flow_categories (flow_id, portion, piece_seq, account_id, category_id, set_by) VALUES (?, 'gastos', -1, ?, ?, 'person')`).run(movementFlowId(spare), w.bank, getCcExpenseCategoryBySlug("deposits")!.id);
  const [both, later] = [deposit(w.savings, "2098-10-31", 2 * X), deposit(w.savings, "2098-11-30", X)];
  link(first, both, X);
  link(second, both, X);
  return { first, second, spare, both, later };
};

describe("a debit a person linked", () => {
  it("funds no other deposit of its pesos", world((w) => {
    const { first, second, spare, both } = twoFundOne(w);
    syncExpenseLinksNow();
    expect(linksOf(spare)).toEqual([]);
    expect(linksOf(first)).toEqual([{ deposit: both, pesos: X, source: "manual" }]);
    expect(linksOf(second)).toEqual([{ deposit: both, pesos: X, source: "manual" }]);
  }));

  it("takes back the link the app had made for it, and the next sync changes nothing", world((w) => {
    const { second, both, later } = twoFundOne(w);
    link(second, later, X, "auto");
    syncExpenseLinksNow();
    const byHand = [{ deposit: both, pesos: X, source: "manual" }];
    expect(linksOf(second)).toEqual(byHand);
    syncExpenseLinksNow();
    expect(linksOf(second)).toEqual(byHand);
  }));

  it("linked for part of its pesos, funds no deposit of all of them", world((w) => {
    const out = debit(w.bank, "2098-11-01", X);
    const [part] = [deposit(w.savings, "2098-10-31", 2 * X), deposit(w.savings, "2098-11-30", X)];
    link(out, part!, 20_000);
    syncExpenseLinksNow();
    expect(linksOf(out)).toEqual([{ deposit: part, pesos: 20_000, source: "manual" }]);
  }));

  it("reads as the deposit it funded, whatever the deposit's own amount", world((w) => {
    const { first } = twoFundOne(w);
    const lines = loadFinalizedCheckingGastosLinesReadOnly().filter((l) => l.statement_line_id === first);
    expect(lines.map((l) => [l.amount_clp, l.category_slug, l.checking_purchase_portion])).toEqual([[X, "deposits", "deposit"]]);
  }));

  it("gets no category from the reading of the expenses, nor does a deposit marked as someone else's: each is a person's answer", world((w) => {
    const [out, bigger, outside] = [debit(w.bank, "2098-11-01", X), deposit(w.savings, "2098-10-31", 2 * X), deposit(w.savings, "2098-11-30", X)];
    const filed = (id: number) => db.prepare(`SELECT c.slug, f.set_by FROM flow_categories f LEFT JOIN cc_expense_categories c ON c.id = f.category_id WHERE f.flow_id = ?`).all(movementFlowId(id));
    link(out, bigger, X, "manual", "gastos");
    markOutsideDeposits([outside], "other");
    syncExpenseLinksNow();
    expect([filed(out), filed(outside)]).toEqual([[{ slug: "deposits", set_by: "person" }], []]);
    db.prepare(`DELETE FROM flow_categories WHERE flow_id = ?`).run(movementFlowId(out));
    syncExpenseLinksNow();
    expect(filed(out)).toEqual([]);
  }));

  it("is no card payment", world((w) => {
    const { first, second } = twoFundOne(w);
    expect(cardPaymentDebitConflict(movementFlowId(first))).toMatch(/linked by hand/);
    expect(cardPaymentDebitConflict(movementFlowId(debit(w.bank, "2098-11-02", X)))).toBeNull();
    expect(second).toBeGreaterThan(first);
  }));
});

describe("the expense line of a debit a person linked, whose text the matcher pairs with nothing", () => {
  /** Pesos, category, portion, what counts as spending and the links the line shows, by line. */
  const linesOf = (out: number) => {
    clearAggregationCache();
    return buildFlowsExpenseLines()
      .filter((l) => l.source === "checking" && l.statement_line_id === out)
      .map((l) => {
        const share = gastosShareOfLine(l, "split", "clp");
        return [l.amount_clp, l.category_slug, l.purchase_key === checkingGastosMovementPurchaseKey(out, "deposit") ? "deposit" : "gastos", share.kind === "spend" ? share.gastos : null, (l.expense_deposit_links ?? []).map((d) => d.payment_clp)];
      });
  };
  const named = (w: World) => debit(w.bank, "2098-11-03", X, NAMED);
  /** Linked to part of a bigger deposit, as the regression's was. */
  const partOfBigger = (w: World, portion: "gastos" | "deposit") => {
    const [out, bigger] = [named(w), deposit(w.savings, "2098-11-30", 2 * X)];
    link(out, bigger, X, "manual", portion);
    syncExpenseLinksNow();
    return { out, bigger };
  };

  it("is a deposit and no spending, on the portion the link is filed on", world((w) => {
    expect(checkingWithdrawalMayAutoMatchDeposit(NAMED)).toBe(false);
    const { out } = partOfBigger(w, "gastos");
    expect(linesOf(out)).toEqual([[X, "deposits", "gastos", 0, [X]]]);
  }));

  it("is one too with the link filed on the deposit portion, and when nothing is filed", world((w) => {
    const { out } = partOfBigger(w, "deposit");
    expect(linesOf(out)).toEqual([[X, "deposits", "deposit", 0, [X]]]);
    db.prepare(`DELETE FROM flow_categories WHERE flow_id = ?`).run(movementFlowId(out));
    expect(linesOf(out)).toEqual([[X, "deposits", "deposit", 0, [X]]]);
    db.prepare(`UPDATE flow_links SET portion = 'gastos' WHERE flow_id = ?`).run(movementFlowId(out));
    expect(linesOf(out)).toEqual([[X, "deposits", "gastos", 0, [X]]]);
  }));

  it("keeps the spending category a person filed on the debit, whichever portion the link is filed on", world((w) => {
    const { out } = partOfBigger(w, "gastos");
    fileUnder(out, "bills");
    expect(linesOf(out)).toEqual([[X, "bills", "gastos", X, [X]]]);
    db.prepare(`UPDATE flow_links SET portion = 'deposit' WHERE flow_id = ?`).run(movementFlowId(out));
    expect(linesOf(out)).toEqual([[X, "bills", "gastos", X, []]]);
  }));

  it("is listed as a deposit too when its text is one the expenses leave out as investment funding", world((w) => {
    const text = "Transf a Fintual Administradora";
    expect([isExcludedCheckingWithdrawal(text), checkingWithdrawalFundsInvestmentCapital(text)]).toEqual([true, true]);
    const [out, bigger] = [debit(w.bank, "2098-11-03", X, text), deposit(w.savings, "2098-11-30", 2 * X)];
    link(out, bigger, X, "manual", "gastos");
    syncExpenseLinksNow();
    expect(linesOf(out)).toEqual([[X, "deposits", "gastos", 0, [X]]]);
  }));

  it("is one deposit line for two linked deposits", world((w) => {
    const out = named(w);
    link(out, deposit(w.savings, "2098-10-31", 20_000), 20_000, "manual", "gastos");
    link(out, deposit(w.savings, "2098-11-30", X - 20_000), X - 20_000, "manual", "gastos");
    syncExpenseLinksNow();
    expect(linesOf(out)).toEqual([[X, "deposits", "gastos", 0, [20_000, X - 20_000]]]);
  }));

  it("stays whole and as filed when the link takes part of the debit", world((w) => {
    const out = named(w);
    link(out, deposit(w.savings, "2098-11-30", 20_000), 20_000, "manual", "gastos");
    fileUnder(out, "bills");
    syncExpenseLinksNow();
    expect(linesOf(out)).toEqual([[X, "bills", "gastos", X, [20_000]]]);
  }));

  it("leaves the rest of a debit its own category beside the part a splittable deposit took, with no second link", world((w) => {
    const [out, reserve] = [named(w), deposit(account("cash_eqs__fondo_reserva"), "2098-11-03", 20_000)];
    link(out, reserve, 20_000, "manual", "gastos");
    fileUnder(out, "bills");
    syncExpenseLinksNow();
    expect(linksOf(out)).toEqual([{ deposit: reserve, pesos: 20_000, source: "manual" }]);
    expect(linesOf(out).map((l) => l.slice(0, 4))).toEqual([
      [20_000, "deposits", "deposit", 0],
      [X - 20_000, "bills", "gastos", X - 20_000],
    ]);
  }));

  it("goes back to what it was when the link is taken back, whether the bank's text is a generic transfer's or not", world((w) => {
    for (const out of [named(w), debit(w.bank, "2098-11-04", X)]) for (const portion of ["gastos", "deposit"] as const) {
      const bigger = deposit(w.savings, "2098-11-30", 2 * X);
      syncExpenseLinksNow();
      const before = linesOf(out);
      expect(before).toEqual([[X, "unclassified", "gastos", X, []]]);
      link(out, bigger, X, "manual", portion);
      db.prepare(`DELETE FROM flow_categories WHERE flow_id = ? AND category_id IS NOT NULL`).run(movementFlowId(out));
      syncExpenseLinksNow();
      expect(linesOf(out)).toEqual([[X, "deposits", portion, 0, [X]]]);
      unlinkHandDeposit({ debit_movement_id: out, deposit_movement_id: bigger });
      syncExpenseLinksNow();
      expect(linesOf(out)).toEqual(before);
    }
  }));
});

describe("a deposit a person linked", () => {
  it("is not offered to another debit of its pesos, and a twin deposit still is", world((w) => {
    const half = 20_000;
    const [small, whole] = [debit(w.bank, "2098-11-03", half), debit(w.bank, "2098-11-05", X)];
    const answered = deposit(w.savings, "2098-11-30", X);
    link(small, answered, half);
    syncExpenseLinksNow();
    expect(linksOf(whole)).toEqual([]);
    const twin = deposit(w.savings, "2098-11-30", X);
    syncExpenseLinksNow();
    expect(linksOf(whole)).toEqual([{ deposit: twin, pesos: X, source: "auto" }]);
  }));
});

describe("claimDebit", () => {
  const claim = (out: number, inn: number, paymentClp: number, source: "auto" | "manual") =>
    claimDebit({ flowId: movementFlowId(out), portion: "gastos", pieceSeq: -1, counterpartFlowId: movementFlowId(inn), paymentClp, source });

  it("lets a debit fund several deposits up to its pesos, whatever portion they are filed on", world((w) => {
    const out = debit(w.bank, "2098-11-01", X);
    const [one, two] = [deposit(w.savings, "2098-11-30", 20_000), deposit(w.savings, "2098-11-30", X)];
    link(out, one, 20_000);
    expect(() => claim(out, two, X - 20_000, "auto")).not.toThrow();
    expect(() => claim(out, two, X - 19_999, "auto")).toThrow(/leave 53219 of it/);
    expect(() => claim(out, two, X - 19_999, "manual")).toThrow(/leave 53219 of it/);
  }));

  it("takes back the app's link when a person's needs its pesos", world((w) => {
    const out = debit(w.bank, "2098-11-01", X);
    const [guess, answer] = [deposit(w.savings, "2098-11-30", X), deposit(w.savings, "2098-11-30", X)];
    link(out, guess, X, "auto");
    expect(() => claim(out, answer, X, "auto")).toThrow(/leave 0 of it/);
    claim(out, answer, X, "manual");
    expect(linksOf(out)).toEqual([]);
  }));
});

describe("the mirrors panel", () => {
  it("lists the debit apart against a deposit nothing else fits, converts neither, and the link can be taken back", world((w) => {
    const { second, both, later } = twoFundOne(w);
    syncExpenseLinksNow();
    const offer = listMirrorPairCandidates().find((c) => c.in.movement_id === later);
    expect([offer?.out.movement_id, offer?.blocked_reason, offer?.hand_linked_deposits.map((d) => d.movement_id)]).toEqual([second, "linked_to_other_deposit", [both]]);
    const row = classifyDepositsReconciliation().rows.find((d) => d.movement_id === later);
    expect(row?.status).toBe("unlinked_for_person");
    settleAutomaticMirrorPairs();
    expect(linksOf(second)).toEqual([{ deposit: both, pesos: X, source: "manual" }]);
    expect(() => convertMirrorPairs([{ out_movement_id: second, in_movement_id: later }])).toThrow(MirrorPairConflictError);

    expect(() => unlinkHandDeposit({ debit_movement_id: second, deposit_movement_id: later })).toThrow(/not linked by hand/);
    unlinkHandDeposit({ debit_movement_id: second, deposit_movement_id: both });
    syncExpenseLinksNow();
    expect(linksOf(second)).toEqual([{ deposit: later, pesos: X, source: "auto" }]);
    expect(listMirrorPairCandidates().find((c) => c.in.movement_id === later)).toMatchObject({ blocked_reason: null, linked: true });
  }));

  it("does not count it as a rival of a free debit", world((w) => {
    const { second, later } = twoFundOne(w);
    const free = debit(w.bank, "2098-11-20", X);
    const offer = listMirrorPairCandidates().find((c) => c.in.movement_id === later);
    expect([offer?.out.movement_id, offer?.out_alternatives, offer?.confidence]).toEqual([free, [], "high"]);
    expect(listMirrorPairCandidates().some((c) => c.out.movement_id === second)).toBe(false);
  }));
});

describe("a deposit a person said someone else paid in, beside a debit they linked", () => {
  const isCandidate = (id: number) => loadDepositMatchCandidates().some((c) => c.movement_id === id);
  const offersOf = (id: number) => listMirrorPairCandidates().filter((c) => c.in.movement_id === id);

  it("neither gets an automatic link or an offer, and unmarking makes the deposit a candidate again", world((w) => {
    const [linked, both] = [debit(w.bank, "2098-11-01", X), deposit(w.savings, "2098-10-31", 2 * X)];
    link(linked, both, X);
    const byHand = [{ deposit: both, pesos: X, source: "manual" }];
    const outside = deposit(w.savings, "2098-11-30", X);
    markOutsideDeposits([outside], "parent_gift");

    syncExpenseLinksNow();
    settleAutomaticMirrorPairs();
    expect(linksOf(linked)).toEqual(byHand);
    expect(isCandidate(outside)).toBe(false);
    expect(offersOf(outside)).toEqual([]);
    expect(() => convertMirrorPairs([{ out_movement_id: linked, in_movement_id: outside }])).toThrow();
    expect(classifyDepositsReconciliation().rows.find((d) => d.movement_id === outside)?.status).toBe("resolved_outside_deposit");

    unmarkOutsideDeposits([outside]);
    syncExpenseLinksNow();
    expect(isCandidate(outside)).toBe(true);
    expect(linksOf(linked)).toEqual(byHand);
    expect(offersOf(outside).map((c) => [c.out.movement_id, c.blocked_reason])).toEqual([[linked, "linked_to_other_deposit"]]);
  }));

  it("no free debit of the month takes the marked one, filed as a deposit or not, and a twin is still found", world((w) => {
    const { spare } = twoFundOne(w);
    const free = debit(w.bank, "2098-11-20", X);
    const outside = db.prepare(`SELECT id FROM movements WHERE account_id = ? AND occurred_on = '2098-11-30'`).pluck().get(w.savings) as number;
    markOutsideDeposits([outside]);
    syncExpenseLinksNow();
    expect([linksOf(spare), linksOf(free)]).toEqual([[], []]);

    const twin = deposit(w.savings, "2098-11-30", X);
    syncExpenseLinksNow();
    expect(linksOf(free)).toEqual([{ deposit: twin, pesos: X, source: "auto" }]);
    unmarkOutsideDeposits([outside]);
    expect(isCandidate(outside)).toBe(true);
  }));

  it("nor a debit of the next month filed as a deposit, which finds the twin", world((w) => {
    const filed = debit(w.bank, "2098-12-05", X);
    db.prepare(`INSERT INTO flow_categories (flow_id, portion, piece_seq, account_id, category_id, set_by) VALUES (?, 'gastos', -1, ?, ?, 'person')`).run(movementFlowId(filed), w.bank, getCcExpenseCategoryBySlug("deposits")!.id);
    const outside = deposit(w.savings, "2098-11-30", X);
    markOutsideDeposits([outside]);
    syncExpenseLinksNow();
    expect(linksOf(filed)).toEqual([]);
    const twin = deposit(w.savings, "2098-11-30", X);
    syncExpenseLinksNow();
    expect(linksOf(filed)).toEqual([{ deposit: twin, pesos: X, source: "auto" }]);
  }));

  it("nor does a debit matched to a transfer into the account, which names no deposit row, land on it", world((w) => {
    const other = account("cash_eqs__cuenta_ahorro_vivienda");
    insertMovement({ fromAccountId: other, toAccountId: w.savings, amount: X, currency: "clp", occurredOn: "2098-11-30", note: "vitest debit claims", evidence: APP_EVIDENCE });
    const outside = deposit(w.savings, "2098-11-30", X);
    markOutsideDeposits([outside]);
    const free = debit(w.bank, "2098-11-20", X);
    syncExpenseLinksNow();
    expect(linksOf(free)).toEqual([]);
  }));
});
