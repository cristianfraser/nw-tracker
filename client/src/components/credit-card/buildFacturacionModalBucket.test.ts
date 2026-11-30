import { clpMoney } from "../../test/lineMoneyFixture";
import { describe, expect, it } from "vitest";
import { buildFacturacionModalBucket } from "./buildFacturacionModalBucket";
import type { FlowCcExpenseLineRow } from "../../types";

function line(
  overrides: Partial<FlowCcExpenseLineRow> & Pick<FlowCcExpenseLineRow, "name"> & Partial<Pick<FlowCcExpenseLineRow, "amount" | "converted" | "billing_value">>
): FlowCcExpenseLineRow {
  return {
    source: "cc",
    statement_line_id: 1,
    account_id: 1,
    expense_month: "2026-06",
    billing_month: "2026-06",
    purchase_month: "2026-06",
    line_role: "purchase",
    occurred_on: "2026-06-01",
    purchase_on: "2026-06-01",
    statement_date: "2026-06-20",
    merchant_key: "x",
    installment_flag: 0,
    nro_cuota_current: null,
    nro_cuota_total: null,
    category_slug: "otros",
    category_unique: false,
    purchase_key: "pk",
    purchase_notes: "",
    big_group_slug: null,
    origin_label: "4242",
    origin: { kind: "card", account_name: null, card_last4: null, additional: false },
    ...clpMoney(0),
    ...overrides,
  };
}

describe("buildFacturacionModalBucket", () => {
  it("files the lines the server marks as financing and as abonos", () => {
    const bucket = buildFacturacionModalBucket([
      line({ statement_line_id: 1, name: { kind: "text", text: "JUMBO" }, ...clpMoney(50_000) }),
      line({ statement_line_id: 2, name: { kind: "text", text: "INTERESES ROTATIVOS" }, ...clpMoney(12_000), is_financing_cost: true }),
      line({ statement_line_id: 3, name: { kind: "text", text: "PAGO" }, ...clpMoney(-100_000), abono: true }),
    ]);
    expect(bucket.gastos.map((l) => (l.name.kind === "text" ? l.name.text : null))).toEqual(["JUMBO"]);
    expect(bucket.costeFinanciero.map((l) => (l.name.kind === "text" ? l.name.text : null))).toEqual(["INTERESES ROTATIVOS"]);
    expect(bucket.abonos.map((l) => (l.name.kind === "text" ? l.name.text : null))).toEqual(["PAGO"]);
  });

  it("never reads the merchant: an unmarked charge is a gasto", () => {
    const bucket = buildFacturacionModalBucket([
      line({ statement_line_id: 4, name: { kind: "text", text: "Servicio Administracion" }, ...clpMoney(2_990) }),
    ]);
    expect(bucket.gastos).toHaveLength(1);
    expect(bucket.costeFinanciero).toHaveLength(0);
  });
});
