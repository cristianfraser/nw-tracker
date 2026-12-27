import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import i18n from "../../i18n";
import { ImportResultView } from "./AccountImportPanel";

const html = (data: Record<string, unknown>) => renderToStaticMarkup(createElement(ImportResultView, { data }));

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
