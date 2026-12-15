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

  it("folds the held rows past 15 into one others row after the heaviest 14, before the liquidated fold", () => {
    const held = Array.from({ length: 16 }, (_, i) => ({ key: `a:${i + 1}`, label: `H${i + 1}`, value: (i + 1) * 100 }));
    const sold = [
      { key: "a:90", label: "S1", value: 0 },
      { key: "a:91", label: "S2", value: 0 },
    ];
    const rows = glanceRowsFromEntries("page", "investment", [...held, ...sold]);
    expect(rows.map((r) => r.key)).toEqual([
      ...Array.from({ length: 14 }, (_, i) => `a:${16 - i}`),
      "o:page",
      "l:page",
    ]);
    expect(rows[14]).toEqual({
      key: "o:page",
      label: "",
      label_i18n_key: "groupPage.accountsTable.others",
      count: 2,
      fold: "others",
    });
    // The fold holds something: never marked as sold.
    expect(rows[14]!.held).toBeUndefined();
  });

  it("lists exactly 15 held rows whole, and every held row of a cash page", () => {
    const fifteen = Array.from({ length: 15 }, (_, i) => ({ key: `a:${i}`, label: `H${i}`, value: 100 + i }));
    expect(glanceRowsFromEntries("page", "investment", fifteen)).toHaveLength(15);
    const sixteen = [...fifteen, { key: "a:99", label: "H99", value: 1 }];
    expect(glanceRowsFromEntries("page", "investment", sixteen).map((r) => r.key).slice(14)).toEqual(["o:page"]);
    expect(glanceRowsFromEntries("page", "cash", sixteen)).toHaveLength(16);
  });
});
