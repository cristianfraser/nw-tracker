import { describe, expect, it } from "vitest";
import { enrichLinesWithNotaDeCreditoPairing, pairNotaDeCreditoAnnulments } from "./ccNotaDeCreditoPairing.js";
import { isNotaDeCreditoMerchant, NOTA_DE_CREDITO_MATCH_MIN_CLP } from "./cards/notaDeCredito.js";
import { withRefundLinks } from "./expenseRefundLinks.js";
import type { FlowCcExpenseLineRow } from "./flowsExpenses.js";

function ccLine(
  overrides: Partial<FlowCcExpenseLineRow> & Pick<FlowCcExpenseLineRow, "statement_line_id" | "amount_clp">
): FlowCcExpenseLineRow {
  return {
    source: "cc",
    account_id: 1,
    expense_month: "2024-11",
    billing_month: "2024-11",
    purchase_month: "2024-11",
    line_role: "purchase",
    occurred_on: "2024-11-22",
    purchase_on: "2024-11-12",
    statement_date: "22/11/2024",
    merchant: "APPLE.COM CL",
    merchant_key: "apple",
    category_slug: "shopping",
    category_unique: false,
    installment_flag: 0,
    nro_cuota_current: null,
    nro_cuota_total: null,
    amount_usd: null,
    amount_usd_at_expense: null,
    purchase_key: "",
    purchase_notes: "",
    big_group_slug: null,
    origin_label: "",
    origin: { kind: "card", account_name: null, card_last4: null, additional: false },
    origin_card_last4: null,
    primary_card_last4: null,
    ...overrides,
  };
}

describe("isNotaDeCreditoMerchant", () => {
  it("matches NOTA DE CREDITO variants", () => {
    expect(isNotaDeCreditoMerchant("NOTA DE CREDITO")).toBe(true);
    expect(isNotaDeCreditoMerchant("NOTA DE CREDITO MONTO US$")).toBe(true);
    expect(isNotaDeCreditoMerchant("MONTO CANCELADO")).toBe(false);
  });
});

describe("pairNotaDeCreditoAnnulments", () => {
  it("pairs a large NOTA DE CREDITO with the most recent prior purchase of the same amount", () => {
    const purchase = ccLine({
      statement_line_id: 100,
      amount_clp: 191_990,
      purchase_on: "2024-11-12",
      expense_month: "2024-11",
    });
    const olderSameAmount = ccLine({
      statement_line_id: 99,
      amount_clp: 191_990,
      purchase_on: "2024-10-05",
      expense_month: "2024-10",
    });
    const nota = ccLine({
      statement_line_id: 200,
      amount_clp: -191_990,
      merchant: "NOTA DE CREDITO",
      purchase_on: "2024-12-14",
      expense_month: "2024-12",
    });

    const pairing = pairNotaDeCreditoAnnulments([olderSameAmount, purchase, nota]);
    expect([...pairing.annulledPurchaseIds]).toEqual([100]);
    expect([...pairing.matchedNotaIds]).toEqual([200]);
    expect(pairing.unmatchedNotaIds.size).toBe(0);
  });

  it("same-day charge + nota pair with each other, not an older innocent purchase", () => {
    const olderRealPayment = ccLine({
      statement_line_id: 99,
      amount_clp: 12_990,
      purchase_on: "2024-09-03",
      expense_month: "2024-09",
    });
    const reversedCharge = ccLine({
      statement_line_id: 100,
      amount_clp: 12_990,
      purchase_on: "2024-10-14",
      expense_month: "2024-10",
    });
    const nota = ccLine({
      statement_line_id: 200,
      amount_clp: -12_990,
      merchant: "NOTA DE CREDITO",
      purchase_on: "2024-10-14",
      expense_month: "2024-10",
    });

    const pairing = pairNotaDeCreditoAnnulments([olderRealPayment, reversedCharge, nota]);
    expect([...pairing.annulledPurchaseIds]).toEqual([100]);
    expect([...pairing.matchedNotaIds]).toEqual([200]);
  });

  it("leaves large NOTA DE CREDITO without a purchase match unpaired (abono via negative amount)", () => {
    const nota = ccLine({
      statement_line_id: 400,
      amount_clp: -43_691,
      merchant: "NOTA DE CREDITO",
      purchase_on: "2021-09-14",
      expense_month: "2021-09",
    });

    const pairing = pairNotaDeCreditoAnnulments([nota]);
    expect(pairing.unmatchedNotaIds.size).toBe(0);
    expect(pairing.matchedNotaIds.size).toBe(0);
    expect(pairing.annulledPurchaseIds.size).toBe(0);
  });

  it("treats small NOTA DE CREDITO as unmatched adjustments", () => {
    const nota = ccLine({
      statement_line_id: 300,
      amount_clp: -NOTA_DE_CREDITO_MATCH_MIN_CLP + 1,
      merchant: "NOTA DE CREDITO",
      purchase_on: "2025-03-10",
      expense_month: "2025-03",
    });
  const purchase = ccLine({
      statement_line_id: 301,
      amount_clp: NOTA_DE_CREDITO_MATCH_MIN_CLP - 1,
      purchase_on: "2025-02-01",
      expense_month: "2025-02",
    });

    const pairing = pairNotaDeCreditoAnnulments([purchase, nota]);
    expect([...pairing.unmatchedNotaIds]).toEqual([300]);
    expect(pairing.annulledPurchaseIds.size).toBe(0);
  });

  it("annotates lines with nota_credito_role", () => {
    const lines = enrichLinesWithNotaDeCreditoPairing([
      ccLine({ statement_line_id: 1, amount_clp: 54_990 }),
      ccLine({
        statement_line_id: 2,
        amount_clp: -54_990,
        merchant: "NOTA DE CREDITO",
        purchase_on: "2025-02-07",
        expense_month: "2025-02",
      }),
    ]);
    expect(lines.find((ln) => ln.statement_line_id === 1)?.nota_credito_role).toBe(
      "annulled_purchase"
    );
    expect(lines.find((ln) => ln.statement_line_id === 2)?.nota_credito_role).toBe("matched_nota");
  });

  it("gives no role to a line of another source that shares a card line's id", () => {
    // Card lines and checking movements are numbered apart, so on a young database their ids meet.
    const purchase = ccLine({ statement_line_id: 1, amount_clp: 54_990 });
    const nota = ccLine({
      statement_line_id: 2,
      amount_clp: -54_990,
      merchant: "NOTA DE CREDITO",
      purchase_on: "2025-02-07",
      expense_month: "2025-02",
    });
    const smallNota = ccLine({
      statement_line_id: 3,
      amount_clp: -NOTA_DE_CREDITO_MATCH_MIN_CLP + 1,
      merchant: "NOTA DE CREDITO",
      purchase_on: "2025-03-10",
      expense_month: "2025-03",
    });
    const movement = (id: number, source: FlowCcExpenseLineRow["source"] = "checking") =>
      ccLine({ source, account_id: 2, statement_line_id: id, amount_clp: 7_000, merchant: "TRANSFER" });
    const others = [movement(1), movement(2), movement(3), movement(2, "manual"), movement(2, "payslip")];

    const lines = enrichLinesWithNotaDeCreditoPairing([...others, purchase, nota, smallNota]);

    for (const line of lines.filter((ln) => ln.source !== "cc")) {
      expect(line.nota_credito_role).toBeUndefined();
      expect(line.refund_of_line_id).toBeUndefined();
    }
    const card = (id: number) => lines.find((ln) => ln.source === "cc" && ln.statement_line_id === id);
    expect(card(1)?.nota_credito_role).toBe("annulled_purchase");
    expect(card(2)).toMatchObject({ nota_credito_role: "matched_nota", refund_of_line_id: 1 });
    expect(card(3)?.nota_credito_role).toBe("unmatched_nota");
    // The step that reads the nota's link finds every refund's purchase among the lines.
    const linked = withRefundLinks(lines.map((ln) => ({ ...ln, purchase_key: "" })));
    expect(linked.filter((ln) => "refund_of" in ln && ln.refund_of != null).map((ln) => [ln.source, ln.statement_line_id])).toEqual([["cc", 2]]);
  });
});

describe("pairNotaDeCreditoAnnulments on a card whose frame is not pesos", () => {
  // A dollar-frame card: two euro lines billed in different facturaciones carry different frame
  // figures and different day pesos, but the nota reverses the charge as printed.
  const usdFrame = (v: number) => ({ value: v, currency: "usd" });
  it("pairs by the line's own amount in its own currency, not its pesos or frame figure", () => {
    const purchase = ccLine({
      statement_line_id: 300,
      amount_clp: 98_000,
      amount: { value: 100, currency: "eur" },
      billing_value: usdFrame(108),
      purchase_on: "2024-10-05",
    });
    const nota = ccLine({
      statement_line_id: 301,
      merchant: "NOTA DE CREDITO",
      amount_clp: -101_000,
      amount: { value: -100, currency: "eur" },
      billing_value: usdFrame(-110),
      purchase_on: "2024-11-12",
    });
    const r = pairNotaDeCreditoAnnulments([purchase, nota]);
    expect([...r.annulledPurchaseIds]).toEqual([300]);
    expect([...r.purchaseLineByNotaId]).toEqual([[301, 300]]);
  });

  it("does not pair a dollar nota with a euro purchase of the same pesos", () => {
    const purchase = ccLine({ statement_line_id: 310, amount_clp: 98_000, amount: { value: 100, currency: "eur" }, billing_value: usdFrame(108) });
    const nota = ccLine({
      statement_line_id: 311,
      merchant: "NOTA DE CREDITO",
      amount_clp: -98_000,
      amount_usd: -108,
      billing_value: usdFrame(-108),
      purchase_on: "2024-11-20",
    });
    expect(pairNotaDeCreditoAnnulments([purchase, nota]).annulledPurchaseIds.size).toBe(0);
  });

  it("annuls from 10,00 of the line's currency: the 10.000-peso floor at a dollar card's scale", () => {
    const pair = (amount: number, id: number) => [
      ccLine({ statement_line_id: id, amount_clp: 9_500, amount_usd: amount, billing_value: usdFrame(amount), purchase_on: "2024-10-05" }),
      ccLine({
        statement_line_id: id + 1,
        merchant: "NOTA DE CREDITO",
        amount_clp: -9_600,
        amount_usd: -amount,
        billing_value: usdFrame(-amount),
        purchase_on: "2024-11-12",
      }),
    ];
    // 10,00 dollars (under 10.000 pesos at the day's rate) annuls its purchase.
    const atFloor = pairNotaDeCreditoAnnulments(pair(10, 320));
    expect([...atFloor.annulledPurchaseIds]).toEqual([320]);
    // 9,99 dollars is an adjustment, as a nota under 10.000 pesos on a peso card.
    const under = pairNotaDeCreditoAnnulments(pair(9.99, 330));
    expect(under.annulledPurchaseIds.size).toBe(0);
    expect([...under.unmatchedNotaIds]).toEqual([331]);
  });

  it("keeps the 10.000-peso floor on a peso card exactly", () => {
    const clpFrame = (v: number) => ({ value: v, currency: "clp" });
    const pair = (pesos: number, id: number) => [
      ccLine({ statement_line_id: id, amount_clp: pesos, billing_value: clpFrame(pesos), purchase_on: "2024-10-05" }),
      ccLine({ statement_line_id: id + 1, merchant: "NOTA DE CREDITO", amount_clp: -pesos, billing_value: clpFrame(-pesos), purchase_on: "2024-11-12" }),
    ];
    expect([...pairNotaDeCreditoAnnulments(pair(NOTA_DE_CREDITO_MATCH_MIN_CLP, 340)).annulledPurchaseIds]).toEqual([340]);
    expect([...pairNotaDeCreditoAnnulments(pair(NOTA_DE_CREDITO_MATCH_MIN_CLP - 1, 350)).unmatchedNotaIds]).toEqual([351]);
  });
});
