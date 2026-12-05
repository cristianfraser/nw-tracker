import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import i18n from "../../i18n";
import { setDecimalSeparatorForFormatting } from "../../format";
import type { CcFacturacionDto } from "../../types";
import { ColumnTable, type TableColumn } from "../../components/ui/ColumnTable";
import { facturacionStreamColumns } from "./facturacionStreamColumns";

beforeEach(() => setDecimalSeparatorForFormatting("comma"));
afterEach(() => setDecimalSeparatorForFormatting("comma"));

/** A synthetic peso card's facturación whose dollar stream bills cuotas of its own plans. */
const row: CcFacturacionDto = {
  billing_month: "2031-06",
  close_date: "30/06/2031",
  close_date_iso: "2031-06-30",
  pay_by: null,
  pay_by_iso: null,
  pay_by_source: null,
  streams: [
    { currency: "clp", facturado: 100_000, cuota_a_pagar: 100_000, deuda_en_cuotas: 100_000, billing_amount: 100_000, rate: null, rate_source: null },
    { currency: "usd", facturado: 127.55, cuota_a_pagar: 77.53, deuda_en_cuotas: 127.54, billing_amount: 115_497, rate: 905.5, rate_source: "live" },
  ],
  facturado_total: 215_497,
  cuota_a_pagar: 170_203,
  deuda_en_cuotas: 216_316,
  is_open_month: false,
  is_provisional_close: false,
  is_next_cycle: false,
  close_date_source: "statement",
  provisional_estimate_total: null,
};

function render(): string {
  const columns: TableColumn<CcFacturacionDto>[] = [
    { key: "month", header: "Month", cell: (r) => r.billing_month, title: true },
    ...facturacionStreamColumns("clp", (key, opts) => i18n.t(key, opts)),
  ];
  return renderToStaticMarkup(createElement(ColumnTable<CcFacturacionDto>, { cardsBelow: "40rem", rows: [row], columns, rowKey: (r) => r.billing_month }));
}

describe("the facturaciones table's stream columns", () => {
  it("draws every stream by one render: the frame stream in its column, the dollar stream with its billing figure and its own cuotas", () => {
    const html = render();
    const frame = "$100.000";
    const dollars = `US$127,55 ($115.497) · ${i18n.t("accountDetail.creditCard.streamCuotas", { amount: "US$77,53" })}`;
    // Desktop: one cell each.
    expect(html).toContain(`<td class="desktop-only mono">${frame}</td>`);
    expect(html).toContain(`>${dollars}</td>`);
    // Mobile: the same figures on the card, under the columns' labels.
    const card = html.slice(html.indexOf('<td class="mobile-only">'));
    expect(card).toContain(`<span class="table-mobile-card__value">${frame}</span>`);
    expect(card).toContain(`<span class="table-mobile-card__value">${dollars}</span>`);
    expect(card).toContain(i18n.t("account.creditCard.colFacturadoIn", { currency: "CLP" }));
    expect(card).toContain(i18n.t("accountDetail.creditCard.colFacturadoOtherStreams"));
  });
});
