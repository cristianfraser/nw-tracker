import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { PayslipPageDraft } from "nw-tracker-contracts/payslipUpload";
import i18n from "../../i18n";
import { PayslipFormDialog } from "./PayslipFormDialog";

/** Invented. */
const DRAFT: PayslipPageDraft = {
  id: "waiting:a.pdf",
  discardable: true,
  form: {
    period_month: "2031-03", employer_name: "Taller Inventado", employer_rut: null, kind: "salary", pension_fund: "habitat", health_provider: null, taxable_base: null,
    total_earnings: 500_000, total_deductions: null, net_pay: 499_000,
    lines: [
      { side: "haber", section: null, label: "Sueldo", amount: 500_000, kind: "base_salary" },
      { side: "descuento", section: null, label: "Concepto 417", amount: 900, kind: null },
    ],
  },
  not_counted: [{ label: "SIS", amount: 7_000, why: "employer" }],
  problems: [{ code: "sums", items: ["net"] }, { code: "unknown_lines", items: ["Concepto 417"] }, { code: "same_month", items: [] }],
  same_month: { document: "x", net_pay: 480_000, replaceable: false },
  deposit: { movement_id: 1, received_on: "2031-03-30", amount: 499_000 },
};

const html = (draft: PayslipPageDraft | null) =>
  renderToStaticMarkup(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(PayslipFormDialog, { draft, onClose: () => {}, onBooked: () => {} })));

it.each(["es", "en"])("shows what was read, why it waits, and where its sums stand (%s)", async (language) => {
  const before = i18n.language;
  await i18n.changeLanguage(language);
  try {
    const page = html(DRAFT);
    const said = (key: string, params: Record<string, unknown> = {}) => i18n.t(`payslipIntake.${key}`, { ...params, interpolation: { escapeValue: false } });
    for (const text of [
      said("problems.sums", { items: said("figures.net") }),
      said("problems.unknown_lines", { items: "Concepto 417" }),
      said("sumHolds"),
      said("notCountedWhy.employer"),
      said("sameMonthOption.add"),
      "2031-03-30",
      'value="Taller Inventado"',
    ]) expect(page).toContain(text);
    // A month two sources bring is not corrected here.
    expect(page).not.toContain(said("sameMonthOption.replace"));
    expect(page).not.toMatch(/payslipIntake\./);
    expect(html(null)).toContain(said("titleType"));
  } finally {
    await i18n.changeLanguage(before);
  }
});
