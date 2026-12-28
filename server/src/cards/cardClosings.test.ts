/** What ends the debt of a card whose statements stopped while it owed: one payment of all of it, or a person's word. Invented cards. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { addDaysIso } from "nw-tracker-contracts/formats/dates";
import { cardClosedPutSchema } from "nw-tracker-contracts/requests/creditCard";
import { accountValueSeriesOnGrid } from "../accountMarkDailyCache.js";
import { accountTodayValue } from "../accountTodayValue.js";
import { hasOpenAppMessage } from "../appMessages.js";
import { clearAggregationCache } from "../cacheRegistry.js";
import { resolveMasterAccountIdForImportCardLast4 } from "../ccConsolidatedCards.js";
import { ccInstallmentDebtDailyFrame } from "../ccInstallmentDebtDaily.js";
import { recordManualCardPayment } from "../ccManualPayments.js";
import { ccOwedByCurrencyAtYmd } from "../ccOwedWalk.js";
import { importCardStatements } from "../ccParsedStatementsApply.js";
import { creditCardInstallmentsResponse } from "../creditCardInstallments.js";
import { buildDashboardAccountRow } from "../dashboardAccounts.js";
import { db } from "../db.js";
import { demoWriteAllowedByPolicy } from "../demoWritePolicy.js";
import { InputError } from "../inputError.js";
import { linkedCreditCardClpForCashCardAsOf } from "../linkedCreditCards.js";
import { getLiabilitiesNavRootNode, getNetWorthNavGroupNodeWithLiabilities, type NavTreeNodeDto } from "../navTree.js";
import { listPortfolioGroupAccountsForApi } from "../portfolioGroupAccountsApi.js";
import { parsedStatements } from "../test/parsedStatementRecords.js";
import { deleteTempCardMaster } from "../test/tempCardMaster.js";
import { APP_EVIDENCE } from "../flows/movementEvidence.js";
import { deleteMovements, insertMovement, movementWrite } from "../movementWrites.js";
import { syncExpenseLinksNow } from "../expenseAssignmentWrites.js";
import { registerExpenseLinkSync } from "../expenseLinkSync.js";
import { cardClosedContradictedKey, cardClosingDto, markCardClosed, settleCardClosings } from "./cardClosedByHand.js";
import { cardDebtGapSpans } from "./cardDebtGaps.js";
import { cardHasOpenCycle, cardOwedUnknownWhy } from "./cardDebtKnown.js";
import { cardIdleSettled } from "./idleSettled.js";

const [CARD, OTHER] = ["7746", "7747"];
const TODAY = "2026-07-15";
let checking = 0;

type Extra = Record<string, string>;
const dmy = (ym: string) => `22/${ym.slice(5)}/${ym.slice(0, 4)}`;
/** A statement of `month` that bills `billed` pesos. */
function bill(month: string, before: string, billed: number, last4 = CARD, extra: Extra = {}) {
  const key = `vitest-closings|${last4}|${month}|${extra.currency ?? "clp"}`;
  return parsedStatements([
    {
      card_group: "A", source_pdf: `${month}-22 estado de cuenta tarjeta ${last4}.pdf`, statement_date: dmy(month), period_from: dmy(before), period_to: dmy(month),
      card_last4: last4, card_product: "MASTER", parser_layout: "wide_master_simple", transaction_date: `10/${month.slice(5)}/${month.slice(0, 4)}`, merchant: "VITEST CLOSINGS",
      dedupe_key: key, canonical_row_id: key, currency: "clp", amount_clp: String(billed), installment_flag: "false",
      statement_monto_facturado: String(billed), statement_deuda_total: String(billed), ...extra,
    },
  ])[0]!;
}
const usdBill = (month: string, before: string, billed: number) =>
  bill(month, before, 0, CARD, {
    card_group: "INTL", source_pdf: `${month}-22 estado de cuenta USD tarjeta ${CARD}.pdf`, parser_layout: "international_usd", currency: "usd", amount_usd: String(billed), amount_clp: "",
    statement_monto_facturado: String(billed), statement_deuda_total: String(billed),
  });
const JAN = () => bill("2026-01", "2025-12", 50000);
const FEB = () => bill("2026-02", "2026-01", 70000);

const put = (...statements: ReturnType<typeof bill>[]) => {
  db.transaction(() => importCardStatements(statements))();
  clearAggregationCache();
};
const card = (last4 = CARD) => resolveMasterAccountIdForImportCardLast4(last4)!;
/** A debit of the checking account whose text pays a card and names none. */
function debit(day: string, amount: number): void {
  movementWrite(() => insertMovement({ accountId: checking, amount: -amount, currency: "clp", occurredOn: day, note: `vitest|Traspaso Internet a T. Crédito|${day}`, evidence: APP_EVIDENCE }));
  clearAggregationCache();
}
/** A transfer to the card that no document of it lists. */
function transfer(day: string, amount: number, currency = "clp", last4 = CARD): number {
  const id = movementWrite(() =>
    insertMovement({
      fromAccountId: checking, toAccountId: card(last4), currency: "clp", occurredOn: day, note: "vitest-closings", flowKind: "pago_tarjeta", evidence: APP_EVIDENCE,
      ...(currency === "clp" ? { amount } : { amount: amount * 900, counterAmount: amount, counterCurrency: currency }),
    })
  );
  clearAggregationCache();
  return id;
}
const remove = (id: number) => {
  movementWrite(() => deleteMovements([id]));
  clearAggregationCache();
};
const at = (today: string) => {
  vi.setSystemTime(new Date(`${today}T15:00:00Z`));
  clearAggregationCache();
};
const owed = (day: string) => ccOwedByCurrencyAtYmd(card(), day)?.owed ?? null;
const unknown = (last4 = CARD) => cardOwedUnknownWhy(card(last4), TODAY) != null;
const mark = (day: string | null) => {
  markCardClosed(card(), day);
  clearAggregationCache();
};
const statusOf = (fn: () => void): number | null => {
  try {
    fn();
    return null;
  } catch (e) {
    if (e instanceof InputError) return e.status;
    throw e;
  }
};

// A movement write judges the cards again, as the app's sync of the expense links does; the links themselves are other rows' business.
beforeAll(() => registerExpenseLinkSync(settleCardClosings));
afterAll(() => registerExpenseLinkSync(() => undefined));
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(`${TODAY}T15:00:00Z`) });
  const leaf = db.prepare(`SELECT id FROM asset_groups WHERE slug = 'cash_eqs__cuenta_corriente'`).get() as { id: number };
  checking = Number(
    db.prepare(`INSERT INTO accounts (asset_group_id, name, notes, import_key) VALUES (?, 'Vitest · closings checking', 'vitest-closings', 'vitest-closings')`).run(leaf.id).lastInsertRowid
  );
  clearAggregationCache();
});
afterEach(() => {
  for (const id of [CARD, OTHER].map((c) => resolveMasterAccountIdForImportCardLast4(c))) {
    if (id == null) continue;
    db.prepare(`DELETE FROM cc_manual_payments WHERE card_account_id = ?`).run(id);
    db.prepare(`DELETE FROM movements WHERE to_account_id = ?`).run(id);
    for (const table of ["app_messages", "condition_facts"]) db.prepare(`DELETE FROM ${table} WHERE condition_key LIKE '%:' || ? OR condition_key LIKE '%:' || ? || ':%'`).run(id, id);
    deleteTempCardMaster(id);
  }
  db.prepare(`DELETE FROM movements WHERE account_id = ? OR from_account_id = ?`).run(checking, checking);
  db.prepare(`DELETE FROM accounts WHERE id = ?`).run(checking);
  vi.useRealTimers();
  clearAggregationCache();
});

/** What the card's surfaces show today of a card that owes nothing since `day`. */
function expectSettledFrom(day: string): void {
  const id = card();
  expect(unknown()).toBe(false);
  expect(owed(day)!.clp).toBe(0);
  expect(owed(TODAY)!.clp).toBe(0);
  expect(accountTodayValue(id)!.value_clp).toBe(0);
  const row = buildDashboardAccountRow(id, "clp")!;
  expect(row).not.toHaveProperty("owed_unknown");
  expect(row.current_value).toBe(0);
  expect(cardHasOpenCycle(id)).toBe(false);
  expect(cardIdleSettled(id)).toBe(true);
}

describe("a payment of all the card owed after its last statement", () => {
  it("settles it from its own day, whichever arrived first", () => {
    const read = () => {
      expectSettledFrom("2026-03-05");
      expect(owed("2026-03-04")).toEqual({ clp: 70000 });
      expect(cardDebtGapSpans([card()])).toEqual([]);
      return {
        settled: db.prepare(`SELECT currency, paid_on FROM card_paid_in_full WHERE account_id = ?`).all(card()),
        anchors: db.prepare(`SELECT as_of_date, currency, amount FROM cc_owed_anchors WHERE account_id = ? ORDER BY as_of_date`).all(card()),
        values: db.prepare(`SELECT as_of_date, value FROM valuations WHERE account_id = ? ORDER BY as_of_date`).all(card()),
      };
    };
    put(JAN(), FEB());
    expect(unknown()).toBe(true);
    const linked = linkedCreditCardClpForCashCardAsOf(TODAY);
    transfer("2026-03-05", 70000);
    const paymentLast = read();
    expect(linkedCreditCardClpForCashCardAsOf(TODAY)).toBe(linked);
    db.prepare(`DELETE FROM movements WHERE to_account_id = ?`).run(card());
    deleteTempCardMaster(card());
    put(JAN());
    transfer("2026-03-05", 70000);
    put(FEB());
    expect(read()).toEqual(paymentLast);
  });

  it("stops counting on the write that removes it, or adds another", () => {
    put(JAN(), FEB());
    const paid = transfer("2026-03-05", 70000);
    expect(unknown()).toBe(false);
    const second = transfer("2026-04-05", 70000);
    expect(unknown()).toBe(true);
    remove(second);
    expect(unknown()).toBe(false);
    remove(paid);
    expect(owed(TODAY)).toBeNull();
    expect(owed("2026-03-04")).toBeNull();
    expect(db.prepare(`SELECT 1 FROM card_paid_in_full WHERE account_id = ?`).get(card())).toBeUndefined();
  });

  it("is judged with the expense links, which every movement write syncs", () => {
    put(JAN(), FEB());
    db.exec("SAVEPOINT vitest_closings");
    try {
      insertMovement({ fromAccountId: checking, toAccountId: card(), amount: 70000, currency: "clp", occurredOn: "2026-03-05", note: "vitest-closings", flowKind: "pago_tarjeta", evidence: APP_EVIDENCE });
      expect(unknown()).toBe(true);
      syncExpenseLinksNow();
      expect(unknown()).toBe(false);
    } finally {
      db.exec("ROLLBACK TO vitest_closings; RELEASE vitest_closings");
      clearAggregationCache();
    }
  });

  it("counts nothing between the write that removes it and the next settle", () => {
    put(JAN(), FEB());
    const paid = transfer("2026-03-05", 70000);
    deleteMovements([paid]);
    expect(db.prepare(`SELECT 1 FROM card_paid_in_full WHERE account_id = ?`).get(card())).toBeDefined();
    expect(unknown()).toBe(true);
    expect(accountTodayValue(card())).toBeNull();
  });

  it("settles only the card the transfer names, of two that owe the same", () => {
    put(JAN(), FEB(), bill("2026-02", "2026-01", 70000, OTHER));
    debit("2026-03-05", 70000);
    expect([unknown(), unknown(OTHER)]).toEqual([true, true]);
    transfer("2026-03-05", 70000, "clp", OTHER);
    expect([unknown(), unknown(OTHER)]).toEqual([true, false]);
  });

  it("settles it when a transfer names the card, and when a hand entry plants its line", () => {
    put(JAN(), FEB());
    const paid = transfer("2026-03-05", 70000);
    expectSettledFrom("2026-03-05");
    remove(paid);
    expect(unknown()).toBe(true);
    recordManualCardPayment({ from_account_id: checking, card_account_id: card(), amount: 70000, currency: "clp", paid_on: "2026-03-05" });
    clearAggregationCache();
    expect(unknown()).toBe(false);
    expect(owed("2026-03-05")).toEqual({ clp: 0 });
  });

  it.each<[string, () => unknown]>([
    ["a partial payment", () => transfer("2026-03-05", 30000)],
    ["two payments of the amount", () => (transfer("2026-03-05", 70000), transfer("2026-04-05", 70000))],
    ["a payment of before its last close", () => transfer("2026-02-15", 70000)],
    ["a debit that pays a card and names none", () => debit("2026-03-05", 70000)],
    ["the amount beside another transfer to the card", () => (transfer("2026-03-05", 70000), transfer("2026-03-20", 10000))],
  ])("leaves it unknown: %s", (_name, pay) => {
    put(JAN(), FEB());
    pay();
    expect(unknown()).toBe(true);
    expect(owed(TODAY)).toBeNull();
  });

  it("needs every currency it owed paid", () => {
    put(JAN(), FEB(), usdBill("2026-02", "2026-01", 25));
    transfer("2026-03-05", 70000);
    expect(unknown()).toBe(true);
    transfer("2026-03-10", 25, "usd");
    expect(unknown()).toBe(false);
    expect(owed("2026-03-04")).toEqual({ clp: 70000, usd: 25 });
    expect(owed("2026-03-09")).toEqual({ clp: 0, usd: 25 });
    expect(owed("2026-03-10")).toEqual({ clp: 0, usd: 0 });
  });

  it("stops counting when a later statement says the card went on", () => {
    put(JAN(), FEB());
    transfer("2026-03-05", 70000);
    expect(unknown()).toBe(false);
    put(bill("2026-06", "2026-05", 20000));
    expect(owed(TODAY)).toEqual({ clp: 20000 });
    expect(db.prepare(`SELECT 1 FROM card_paid_in_full WHERE account_id = ?`).get(card())).toBeUndefined();
  });
});

describe("the days a chart read before the write", () => {
  const DAYS = ["2026-02-22", "2026-03-04", "2026-03-20", "2026-05-04", "2026-05-06"];
  // Nothing clears the cached series here: only the change log does, as on the server.
  const GRID = Array.from({ length: 74 }, (_, i) => addDaysIso(DAYS[0]!, i));
  const drawn = () => {
    const values = accountValueSeriesOnGrid({ account_id: card() }, GRID, "clp");
    return DAYS.map((d) => values[GRID.indexOf(d)]!).map((v) => (v == null ? null : Math.abs(v)));
  };
  const pay = (day: string, amount: number) =>
    movementWrite(() =>
      insertMovement({ fromAccountId: checking, toAccountId: card(), amount, currency: "clp", occurredOn: day, note: "vitest-closings", flowKind: "pago_tarjeta", evidence: APP_EVIDENCE })
    );

  it("follow a payment that comes and goes", () => {
    put(JAN(), FEB());
    const unpaid = drawn();
    expect(unpaid.slice(1)).toEqual([null, null, null, null]);
    const paid = pay("2026-03-05", 70000);
    expect(drawn().slice(1)).toEqual([70000, 0, 0, 0]);
    movementWrite(() => deleteMovements([paid]));
    expect(drawn()).toEqual(unpaid);
  });

  it("follow a mark, the payment that contradicts it and its end", () => {
    put(JAN(), FEB());
    const unmarked = drawn();
    markCardClosed(card(), "2026-03-10");
    expect(drawn().slice(1)).toEqual([null, 0, 0, 0]);
    const later = pay("2026-05-05", 30000);
    expect(drawn()).toEqual(unmarked);
    movementWrite(() => deleteMovements([later]));
    expect(drawn().slice(1)).toEqual([null, 0, 0, 0]);
    markCardClosed(card(), null);
    expect(drawn()).toEqual(unmarked);
  });
});

describe("a card a person marks as closed", () => {
  it("owes nothing from that day, is unknown before it, and is unknown again when undone", () => {
    put(JAN(), FEB());
    expect(cardClosingDto(card())).toEqual({ closed_on: null, contradicted_on: null });
    mark("2026-05-10");
    expectSettledFrom("2026-05-10");
    expect(owed("2026-02-22")).not.toBeNull();
    expect(owed("2026-05-09")).toBeNull();
    expect(cardDebtGapSpans([card()])).toEqual([{ from: "2026-02-23", to: "2026-05-09" }]);
    expect(buildDashboardAccountRow(card(), "clp")).toMatchObject({ card_closing: { closed_on: "2026-05-10", contradicted_on: null } });
    mark(null);
    expect(unknown()).toBe(true);
    expect(owed(TODAY)).toBeNull();
    expect(cardClosingDto(card())).toEqual({ closed_on: null, contradicted_on: null });
  });

  it("leaves the sidebar and stays in its group's list, where it can be undone", async () => {
    put(JAN(), FEB());
    const inTree = (n: NavTreeNodeDto): boolean => n.account_id === card() || n.children.some(inTree);
    const members = (n: NavTreeNodeDto): number[] => [...(n.member_account_ids ?? []), ...n.children.flatMap(members)];
    expect(inTree(getLiabilitiesNavRootNode()!)).toBe(true);
    mark("2026-05-10");
    const sidebar = getLiabilitiesNavRootNode()!;
    expect(inTree(sidebar)).toBe(false);
    expect(members(sidebar)).toContain(card());
    expect((await listPortfolioGroupAccountsForApi("liabilities_credit_card")).map((a) => a.id)).toContain(card());
    expect(inTree(getNetWorthNavGroupNodeWithLiabilities({ includeChartInactiveAccounts: true })!)).toBe(true);
  });

  it("shows no cuota left of its plans on any later day", () => {
    const cuota = (month: string, before: string, n: number) =>
      bill(month, before, 5000, CARD, {
        dedupe_key: `vitest-closings|plan|${month}`, canonical_row_id: `vitest-closings|plan|${month}`, transaction_date: "10/01/2026", merchant: "VITEST CUOTAS", amount_clp: "5000",
        installment_flag: "true", nro_cuota_current: String(n), nro_cuota_total: "12", valor_cuota_mensual_clp: "5000", monto_total_a_pagar_clp: "60000", statement_deuda_total: String(60000 - 5000 * (n - 1)),
      });
    put(cuota("2026-01", "2025-12", 1), cuota("2026-02", "2026-01", 2));
    expect(unknown()).toBe(true);
    // The bill alone is not all it owed.
    const billOnly = transfer("2026-03-05", 5000);
    expect(unknown()).toBe(true);
    remove(billOnly);
    mark("2026-03-20");
    expectSettledFrom("2026-03-20");
    expect(ccInstallmentDebtDailyFrame(card(), ["2026-03-19", "2026-03-31", "2026-05-31", TODAY])).toEqual([null, 0, 0, 0]);
    const page = creditCardInstallmentsResponse(card());
    expect(page.purchases).toEqual([]);
    expect(page.totals.total_remaining_principal).toBe(0);
    expect(page.cupo!.used).toBe(0);
    expect(page.months.every((m) => m.month < "2026-03")).toBe(true);
    // As the months pass, nothing of the plan comes back.
    at("2027-02-15");
    expect(owed("2027-01-31")!.clp).toBe(0);
    expect(accountTodayValue(card())!.value_clp).toBe(0);
  });

  it("gives way to a later statement, tells the person until the mark is moved or undone", () => {
    put(JAN(), FEB());
    mark("2026-03-10");
    const key = cardClosedContradictedKey(card());
    put(bill("2026-06", "2026-05", 20000));
    expect(owed(TODAY)).toEqual({ clp: 20000 });
    expect(cardClosingDto(card())).toMatchObject({ closed_on: "2026-03-10" });
    expect(cardClosingDto(card())!.contradicted_on).not.toBeNull();
    expect(hasOpenAppMessage(key)).toBe(true);
    mark("2026-07-01");
    expect(hasOpenAppMessage(key)).toBe(false);
    expect(owed(TODAY)).toEqual({ clp: 0 });
    mark(null);
    expect(owed(TODAY)).toEqual({ clp: 20000 });
  });

  it("gives way to a later payment no document of the card lists", () => {
    put(JAN(), FEB());
    mark("2026-03-10");
    const later = transfer("2026-05-05", 30000);
    expect(unknown()).toBe(true);
    expect(cardClosingDto(card())).toEqual({ closed_on: "2026-03-10", contradicted_on: "2026-05-05" });
    expect(hasOpenAppMessage(cardClosedContradictedKey(card()))).toBe(true);
    remove(later);
    expect(hasOpenAppMessage(cardClosedContradictedKey(card()))).toBe(false);
    expect(owed(TODAY)).toEqual({ clp: 0 });
  });

  it("ends the condition when the mark is undone", () => {
    put(JAN(), FEB());
    mark("2026-03-10");
    put(bill("2026-06", "2026-05", 20000));
    expect(hasOpenAppMessage(cardClosedContradictedKey(card()))).toBe(true);
    mark(null);
    expect(hasOpenAppMessage(cardClosedContradictedKey(card()))).toBe(false);
  });

  it("stays when a later statement bills nothing", () => {
    put(JAN(), FEB());
    mark("2026-03-10");
    put(bill("2026-06", "2026-05", 0));
    expect(cardClosingDto(card())).toEqual({ closed_on: "2026-03-10", contradicted_on: null });
    expect(owed(TODAY)!.clp).toBe(0);
  });

  it("is refused for a day the documents contradict, a day to come and a card whose debt is known", () => {
    put(JAN(), FEB());
    expect(statusOf(() => mark("2026-02-01"))).toBe(400);
    expect(statusOf(() => mark("2026-07-16"))).toBe(400);
    transfer("2026-03-05", 70000);
    expect(statusOf(() => mark("2026-05-10"))).toBe(409);
    expect(cardClosingDto(card())).toBeNull();
    expect(cardClosedPutSchema.safeParse({ closed_on: "10/05/2026" }).success).toBe(false);
    expect(demoWriteAllowedByPolicy("PUT", "/api/accounts/1/card-closed")).toBe(false);
  });
});
