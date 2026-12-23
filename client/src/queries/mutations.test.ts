import { clpMoney } from "../test/lineMoneyFixture";
import { describe, expect, it } from "vitest";
import {
  applyCcExpenseLineCategoryPatch,
  applyCardRefundLinkPatch,
  applyCcExpenseLineCategoryPatchFromServer,
  applyLineCuotasPatch,
  patchHomeRows,
  type PatchCcExpenseLineCategoryVars,
} from "./mutations";
import type { DashboardBundle } from "./fetchers";
import type { FlowCcExpenseLineRow, FlowsExpenseLinesResponse, LatestMovementRow } from "../types";

function sampleData(): FlowsExpenseLinesResponse {
  return {
    unit: "clp",
    selector: { kind: "big_group", slug: "trip", include_pre_tax: false },
    categories: [],
    big_groups: [],
    lines: [
      {
        source: "cc",
        statement_line_id: 42,
        account_id: 32,
        expense_month: "2025-05",
        billing_month: "2025-05",
        purchase_month: "2025-05",
        line_role: "purchase",
        occurred_on: "2025-05-10",
        purchase_on: "2025-05-10",
        statement_date: "22/05/2025",
        ...clpMoney(10_000),
        name: { kind: "text", text: "TEST" },
        merchant_key: "TEST",
        installment_flag: 0,
        nro_cuota_current: null,
        nro_cuota_total: null,
        category_slug: "supermarket",
        category_unique: false,
        purchase_key: "line-pr:test",
        purchase_notes: "",
        big_group_slug: null,
        origin_label: "4242",
        origin: { kind: "card", account_name: null, card_last4: null, additional: false },
      },
    ],
  };
}

function sampleLine() {
  return lineAt(sampleData(), 0);
}

function lineAt(data: FlowsExpenseLinesResponse | null | undefined, index: number) {
  const line = data?.lines[index];
  if (line === undefined) throw new Error(`expected an expense line at index ${index}`);
  return line;
}

describe("applyCcExpenseLineCategoryPatch", () => {
  it("updates category and unique on the matching line", () => {
    const next = applyCcExpenseLineCategoryPatch(sampleData(), {
      lineId: 42,
      source: "cc",
      unique: true,
      category_slug: "food",
    });
    expect(lineAt(next, 0).category_slug).toBe("food");
    expect(lineAt(next, 0).category_unique).toBe(true);
  });

  it("moves the vendor's other lines that follow its rule, only when the change writes that rule", () => {
    const { lines, ...rest } = sampleData();
    const edited = { ...lines[0]!, category_vendor: "TEST", category_by_rule: true as const };
    const other = { statement_line_id: 43, purchase_key: "line-pr:other" };
    const data = {
      ...rest,
      lines: [
        edited,
        { ...edited, ...other, source: "checking" as const },
        { ...edited, ...other, category_by_rule: undefined, category_unique: true },
        { ...edited, ...other, category_vendor: "ANOTHER" },
      ],
    };
    const slugs = (vars: Partial<PatchCcExpenseLineCategoryVars>) =>
      applyCcExpenseLineCategoryPatch(data, { lineId: 42, source: "cc", unique: false, ...vars })!.lines.map((l) => l.category_slug);
    const kept = ["supermarket", "supermarket", "supermarket"];
    expect(slugs({ category_slug: "food" })).toEqual(["food", "food", "supermarket", "supermarket"]);
    expect(slugs({ clear_category: true })).toEqual(["unclassified", "unclassified", "supermarket", "supermarket"]);
    expect(slugs({ category_slug: "food", unique: true })).toEqual(["food", ...kept]);
    expect(slugs({ category_slug: "food", rule_link: { kind: "app", key: "X" } })).toEqual(["food", ...kept]);
  });

  it("clears category to unclassified", () => {
    const next = applyCcExpenseLineCategoryPatch(sampleData(), {
      lineId: 42,
      source: "cc",
      unique: false,
      clear_category: true,
    });
    expect(lineAt(next, 0).category_slug).toBe("unclassified");
  });

  it("patches by category_statement_line_id anchor (installment total row)", () => {
    const data: FlowsExpenseLinesResponse = {
      ...sampleData(),
      lines: [
        {
          ...sampleLine(),
          statement_line_id: -29,
          line_role: "installment_purchase_total",
          category_statement_line_id: 501,
          category_unique: false,
          purchase_key: "installment-h:32:2025-01-01:12:TEST",
        },
        {
          ...sampleLine(),
          statement_line_id: 501,
          line_role: "installment_cuota",
          category_unique: false,
          purchase_key: "installment-h:32:2025-01-01:12:TEST",
        },
      ],
    };
    const next = applyCcExpenseLineCategoryPatch(data, {
      lineId: 501,
      source: "cc",
      unique: true,
    });
    expect(next?.lines.every((ln) => ln.source === "cc" && ln.category_unique)).toBe(true);
  });

  it("does not patch cc line when source is checking (id collision)", () => {
    const data: FlowsExpenseLinesResponse = {
      ...sampleData(),
      lines: [
        { ...sampleLine(), source: "cc", statement_line_id: 999, category_unique: false },
        {
          ...sampleLine(),
          source: "checking",
          statement_line_id: 999,
          name: { kind: "text", text: "Cargo Mercado Capitales" },
          purchase_key: "checking-mv:999",
          category_unique: false,
        },
      ],
    };
    const next = applyCcExpenseLineCategoryPatch(data, {
      lineId: 999,
      source: "checking",
      unique: true,
    });
    expect(next?.lines.find((ln) => ln.source === "checking")?.category_unique).toBe(true);
    expect(next?.lines.find((ln) => ln.source === "cc")?.category_unique).toBe(false);
  });

  it("applyCcExpenseLineCategoryPatchFromServer updates all lines with purchase_key", () => {
    const data: FlowsExpenseLinesResponse = {
      ...sampleData(),
      lines: [
        { ...sampleLine(), statement_line_id: 10, purchase_key: "pk-a", category_unique: false },
        { ...sampleLine(), statement_line_id: 11, purchase_key: "pk-a", category_unique: false },
        { ...sampleLine(), statement_line_id: 12, purchase_key: "pk-b", category_unique: false },
      ],
    };
    const next = applyCcExpenseLineCategoryPatchFromServer(data, {
      accountId: 32,
      purchaseKey: "pk-a",
      category_slug: "fun",
      unique: true,
    });
    expect(lineAt(next, 0).category_unique).toBe(true);
    expect(lineAt(next, 0).category_slug).toBe("fun");
    expect(lineAt(next, 1).category_unique).toBe(true);
    expect(lineAt(next, 2).category_unique).toBe(false);
  });
});

describe("patchHomeRows", () => {
  const side = { direction: "out" } as LatestMovementRow;
  const bundle = (rows: LatestMovementRow[]) => ({ dash: {}, latestMovements: { rows } }) as unknown as DashboardBundle;

  it("patches the purchase's row of «Últimos movimientos» and keeps everything else as it is", () => {
    const line = sampleLine();
    const edited = { ...side, kind: "expense", on: "2025-05-10", line } as LatestMovementRow;
    const other = { ...side, kind: "expense", on: "2025-05-09", line: { ...line, statement_line_id: 43, purchase_key: "line-pr:other" } } as LatestMovementRow;
    const income = { ...side, kind: "income", on: "2025-05-08" } as LatestMovementRow;
    const before = bundle([edited, other, income]);
    const after = patchHomeRows((lines) =>
      applyCcExpenseLineCategoryPatch({ lines }, { lineId: 42, source: "cc", unique: true, category_slug: "food" })!.lines
    )(before);

    const rows = after.latestMovements!.rows;
    expect(rows[0]).toMatchObject({ line: { category_slug: "food", category_unique: true } });
    expect(rows[1]).toBe(other);
    expect(rows[2]).toBe(income);
    expect(after.dash).toBe(before.dash);
    expect(edited).toMatchObject({ line: { category_unique: false } });
  });
});

describe("applyLineCuotasPatch", () => {
  const charge = (): FlowCcExpenseLineRow => ({ ...sampleLine(), billing_value: { value: 10_000, currency: "clp" }, can_make_installment: true });
  const byLine = (cuotas_totales: number | null) => ({ accountId: 32, lineId: 42, cuotas_totales });
  const whole = { wholePrices: true };

  it("converts, changes and undoes a purchase shown whole, its price and day kept", () => {
    const [converted] = applyLineCuotasPatch([charge()], byLine(3), whole);
    expect(converted).toMatchObject({
      line_role: "installment_purchase_total",
      nro_cuota_total: 3,
      amount: charge().amount,
      occurred_on: charge().occurred_on,
      can_edit_installment: true,
      can_make_installment: false,
    });
    const [changed] = applyLineCuotasPatch([converted!], byLine(6), whole);
    expect(changed).toEqual({ ...converted, nro_cuota_total: 6 });
    const [undone] = applyLineCuotasPatch([changed!], byLine(null), whole);
    expect(undone).toMatchObject({ line_role: "purchase", installment_flag: 0, can_make_installment: true, can_edit_installment: false });
  });

  it("leaves what only the server can split or date, and other purchases", () => {
    const cuota = { ...charge(), line_role: "installment_cuota" as const, installment_purchase_id: 7, nro_cuota_total: 3 };
    const typed = { ...cuota, line_role: "installment_purchase_total" as const, statement_line_id: -5 };
    const inCuotas = [charge(), cuota];
    expect(applyLineCuotasPatch(inCuotas, byLine(6), { wholePrices: false })).toEqual(inCuotas);
    expect(applyLineCuotasPatch([typed], { accountId: 32, purchaseId: 7, cuotas_totales: null }, whole)).toEqual([typed]);
    expect(applyLineCuotasPatch([typed], { accountId: 32, purchaseId: 7, cuotas_totales: 6 }, whole)[0]!.nro_cuota_total).toBe(6);
    expect(applyLineCuotasPatch([charge()], { ...byLine(3), accountId: 33 }, whole)).toEqual([charge()]);
  });
});

describe("applyCardRefundLinkPatch", () => {
  const purchase = { line_id: 7, purchase_key: "line-pr:bought", purchase_date: "2025-05-01", name: { kind: "text" as const, text: "STORE" }, category_slug: "food" };
  const vars = { account_id: 32, line_id: 42, purchase };

  it("names the purchase on the credit, which takes its category only while it has none", () => {
    const credit = { ...sampleLine(), category_slug: "unclassified", refund_suggestion: { ...purchase, amount: { value: 1, currency: "clp" } } };
    const [linked, other] = applyCardRefundLinkPatch([credit, { ...credit, statement_line_id: 43 }], vars);
    expect(linked).toMatchObject({
      refund_of: { line_id: 7, purchase_date: "2025-05-01", manual: true },
      name: { kind: "refund_of", purchase: { kind: "text", text: "STORE" } },
      category_slug: "food",
      category_unique: true,
    });
    expect(linked!.refund_suggestion).toBeUndefined();
    expect(other!.refund_of).toBeUndefined();
    expect(applyCardRefundLinkPatch([{ ...credit, category_slug: "fun" }], vars)[0]).toMatchObject({ category_slug: "fun", category_unique: false });
  });
});
