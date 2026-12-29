import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import i18n from "../../i18n";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AccountImportPanel, ImportResultView, pensionCertificatesSlot } from "./AccountImportPanel";

const html = (data: Record<string, unknown>) => renderToStaticMarkup(createElement(ImportResultView, { data }));

describe("the result of an AFP certificates upload", () => {
  it("says whose they are, what they cover and what became of them", async () => {
    await i18n.changeLanguage("en");
    const pair = { afp: "AFP UNO", from_period: "2090-01", to_period: "2093-05" };
    const applied = html({ status: "applied", ...pair, rows_added: 7, rows_waiting: 1, account_ids: [3] });
    expect(applied).toContain("AFP UNO certificates of 2090-01 to 2093-05 imported · rows added: 7");
    expect(applied).toContain("not checked against your AFP");
    expect(applied).toContain("1 rows wait for a unit value");
    expect(html({ status: "duplicate", ...pair })).toContain("already imported");
    const refused = html({ status: "refused", afp: "AFP UNO", reasons: ["they start late", "another"] });
    expect(refused).toContain("they start late; another");
    expect(refused).toContain('class="error"');
  });

  it("is sent only with both files", () => {
    const slot = pensionCertificatesSlot(null, (key) => key);
    expect(slot).toMatchObject({ kind: "multi-file", needsAll: true, fields: [{ name: "contributions" }, { name: "movements" }] });
    const panel = renderToStaticMarkup(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(AccountImportPanel, { accountId: null, slots: [slot] })));
    expect(panel).toMatch(/<button[^>]*disabled/);
  });
});

describe("the result of a deposit certificate upload", () => {
  it("says the year, its periods and what became of it", async () => {
    await i18n.changeLanguage("en");
    const applied = html({ status: "applied", year: 2093, periods: 2, rows_changed: 4, notices: ["look at this"] });
    expect(applied).toContain("Certificate of 2093 imported · deposit periods: 2 · rows changed: 4");
    expect(applied).toContain("look at this");
    expect(html({ status: "duplicate", year: 2093, periods: 2 })).toContain("already imported");
    const held = html({ status: "held", year: 2093, periods: 2, reason: "another amount" });
    expect(held).toContain("another amount");
    expect(held).toContain('class="error"');
  });
});
