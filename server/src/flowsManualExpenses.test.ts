import { afterEach, describe, expect, it } from "vitest";
import { db } from "./db.js";
import { buildFlowsExpensesPayload } from "./flowsExpenses.js";
import {
  normalizeManualExpenseNote,
  validateManualExpenseCategorySlug,
} from "./flowsManualExpenses.js";
import { assignFlowExpenseLineCategory } from "./expenseAssignmentWrites.js";

describe("flowsManualExpenses", () => {
  const insertedIds: number[] = [];

  afterEach(() => {
    for (const id of insertedIds.splice(0)) {
      db.prepare(`DELETE FROM expense_entries WHERE id = ?`).run(id);
    }
  });

  it("validateManualExpenseCategorySlug rejects totals and unknown slugs", () => {
    expect(validateManualExpenseCategorySlug("supermarket")).toBe("supermarket");
    expect(() => validateManualExpenseCategorySlug("Total mensual (Gasto)")).toThrow(/invalid/);
    expect(() => validateManualExpenseCategorySlug("no_cuenta")).toThrow(/not allowed/);
    expect(() => validateManualExpenseCategorySlug("nope")).toThrow(/unknown/);
  });

  it("normalizeManualExpenseNote prefixes manual rows", () => {
    expect(normalizeManualExpenseNote(null)).toBe("manual:");
    // No other prefix is special: whatever the user types is the description of a manual row.
    expect(normalizeManualExpenseNote("synthetic:typed by hand")).toBe("manual:synthetic:typed by hand");
    expect(normalizeManualExpenseNote("rent backfill")).toBe("manual:rent backfill");
  });

  it("merges manual expense_entries into gastos payload", () => {
    const r = db
      .prepare(
        `INSERT INTO expense_entries (amount_minor, spent_on, category, note, merchant)
         VALUES (?, ?, ?, ?, ?)`
      )
      .run(123_456, "2099-03-31", "supermarket", "synthetic:excel-gap|2099-03|supermarket", "Market");
    const id = Number(r.lastInsertRowid);
    insertedIds.push(id);

    const payload = buildFlowsExpensesPayload();
    const line = payload.lines.find((ln) => ln.source === "manual" && ln.statement_line_id === id);
    expect(line).toBeDefined();
    expect(line?.category_slug).toBe("supermarket");
    expect(line?.name).toEqual({ kind: "text", text: "Market" });
    expect(line?.manual_description).toBe("Market");
    expect(line?.expense_month).toBe("2099-03");
    expect(line?.converted?.value).toBe(123_456);
    const inUsd = buildFlowsExpensesPayload("usd").lines.find((ln) => ln.source === "manual" && ln.statement_line_id === id);
    expect(inUsd?.converted?.currency).toBe("usd");
    expect(inUsd?.converted?.value).toBeGreaterThan(0);
    expect(inUsd?.amount).toEqual({ value: 123_456, currency: "clp" });
    expect(line?.origin_label).toBe("Manual");
    expect(line?.purchase_key).toBe(`manual:${id}`);
  });

  it("assignFlowExpenseLineCategory rejects manual source", () => {
    expect(() =>
      assignFlowExpenseLineCategory({
        lineId: 1,
        source: "manual",
        unique: false,
        categorySlug: "supermarket",
      })
    ).toThrow(/not editable/);
  });
});
