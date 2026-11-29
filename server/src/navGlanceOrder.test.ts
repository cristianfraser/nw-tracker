import { describe, expect, it } from "vitest";
import { glanceRowKey, glanceRowsFromEntries } from "./navGlanceOrder.js";

describe("glance rows on the nav tree", () => {
  const entries = [
    { key: "g:small", label: "Small", value: 100 },
    { key: "a:7", label: "Sold B", value: 0 },
    { key: "g:big", label: "Big", value: 5_000 },
    { key: "a:8", label: "Sold A", value: 0.2 },
    { key: "g:b", label: "B", value: 100 },
  ];

  it("ranks held rows heaviest first, then by name, and folds the sold ones on an investment page", () => {
    expect(glanceRowsFromEntries("page", "investment", entries)).toEqual([
      { key: "g:big", label: "Big" },
      { key: "g:b", label: "B" },
      { key: "g:small", label: "Small" },
      { key: "l:page", label: "", label_i18n_key: "groupPage.accountsTable.liquidated", count: 2, held: false },
    ]);
  });

  it("lists the sold rows by name on a cash page, and one sold row alone", () => {
    expect(glanceRowsFromEntries("page", "cash", entries).map((r) => r.key)).toEqual([
      "g:big",
      "g:b",
      "g:small",
      "a:8",
      "a:7",
    ]);
    expect(glanceRowsFromEntries("page", "investment", entries.slice(0, 3)).map((r) => r.key)).toEqual([
      "g:big",
      "g:small",
      "a:7",
    ]);
  });

  it("keys rows as the client's table does", () => {
    expect(glanceRowKey({ account_id: 12, slug: "account_12" })).toBe("a:12");
    expect(glanceRowKey({ account_id: null, slug: "retirement" })).toBe("g:retirement");
  });
});
