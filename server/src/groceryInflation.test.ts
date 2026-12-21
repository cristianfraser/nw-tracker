import { describe, expect, it } from "vitest";
import { db } from "./db.js";
import { groceryInflation } from "./groceryInflation.js";

/**
 * The index reads every receipt and both IPC tables, so each test runs inside a transaction that
 * empties them, writes its own synthetic rows and is rolled back: nothing it writes outlives it,
 * and no other file's rows reach it.
 */
function withOwnData(fill: () => void): ReturnType<typeof groceryInflation> {
  db.exec("BEGIN");
  try {
    db.exec(`DELETE FROM grocery_receipts; DELETE FROM grocery_products; DELETE FROM ipc_daily; DELETE FROM ipc_division_monthly;`);
    fill();
    return groceryInflation();
  } finally {
    db.exec("ROLLBACK");
  }
}

let receiptSeq = 0;

function product(name: string, baseUnit = "un"): number {
  return Number(
    db.prepare(`INSERT INTO grocery_products (name, base_unit) VALUES (?, ?)`).run(`vitest-infl ${name}`, baseUnit).lastInsertRowid
  );
}

function alias(productId: number, barcode: string, content: number): void {
  db.prepare(`INSERT INTO grocery_product_aliases (store_chain, barcode, product_id, content) VALUES ('lider', ?, ?, ?)`).run(
    barcode,
    productId,
    content
  );
}

type Line = { product: number; total: number; qty?: string; discount?: number; kg?: boolean; barcode?: string };

function buy(month: string, lines: Line[]): void {
  receiptSeq += 1;
  const total = lines.reduce((s, l) => s + l.total - (l.discount ?? 0), 0);
  const receiptId = Number(
    db
      .prepare(
        `INSERT INTO grocery_receipts (receipt_key, source, source_key, receipt_number, store_chain, branch, purchased_at, total_clp, payments_json)
         VALUES (?, 'vitest', ?, ?, 'lider', 'VITEST', ?, ?, '[]')`
      )
      .run(`lider|${receiptSeq}|${month}-15`, `<vitest-infl-${receiptSeq}@x>`, String(receiptSeq), `${month}-15 10:00:00`, total)
      .lastInsertRowid
  );
  const ins = db.prepare(
    `INSERT INTO grocery_receipt_items (receipt_id, position, barcode, description, qty, qty_unit, unit_price_clp, total_clp, discount_clp, product_id, product_source)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'manual')`
  );
  lines.forEach((l, i) =>
    ins.run(receiptId, i, l.barcode ?? null, `VITEST ITEM ${l.product}`, l.qty ?? "1", l.kg ? "kg" : "un", l.total, l.total, l.discount ?? 0, l.product)
  );
}

function ipc(months: string[], total: number[], food: number[] | null): void {
  months.forEach((m, i) => {
    db.prepare(`INSERT INTO ipc_daily (date, ipc_index) VALUES (?, ?)`).run(`${m}-01`, total[i]);
    if (food) db.prepare(`INSERT INTO ipc_division_monthly (division, date, ipc_index) VALUES ('01', ?, ?)`).run(`${m}-01`, food[i]);
  });
}

const MONTHS = ["2037-01", "2037-02", "2037-03", "2037-04", "2037-05"];
const geo = (xs: number[]) => Math.exp(xs.reduce((s, x) => s + Math.log(x), 0) / xs.length);

describe("groceryInflation", () => {
  it("chains Jevons month to month, nulls a month the coverage rule leaves out and holds its level", () => {
    const res = withOwnData(() => {
      const ps = ["A", "B", "C", "D", "E"].map((n) => product(n));
      const prices: Record<string, number[]> = {
        "2037-01": [100, 200, 300, 400, 500],
        "2037-02": [110, 200, 330, 400, 500],
        // March misses E: 4 matches; April compares with March, also 4: both null.
        "2037-03": [120, 210, 330, 400, 0],
        "2037-04": [120, 220, 330, 420, 520],
        "2037-05": [132, 220, 330, 420, 520],
      };
      for (const m of MONTHS) buy(m, ps.flatMap((p, i) => (prices[m]![i] ? [{ product: p, total: prices[m]![i]! }] : [])));
      ipc(MONTHS, [100, 101, 102, 103, 104], [200, 204, 206, 208, 210]);
    });
    expect(res.status).toBe("ok");
    expect(res.points.map((p) => p.month)).toEqual(MONTHS);
    const feb = 100 * geo([1.1, 1, 1.1, 1, 1]);
    const may = feb * geo([1.1, 1, 1, 1, 1]);
    expect(res.points[0]!.paid).toBe(100);
    expect(res.points[1]!.paid).toBeCloseTo(feb, 10);
    expect(res.points[2]).toMatchObject({ paid: null, matched_products: 4 });
    expect(res.points[3]).toMatchObject({ paid: null, matched_products: 4 });
    expect(res.points[4]!.paid).toBeCloseTo(may, 10);
    expect(res.change.paid!.cumulative).toBeCloseTo(may / 100 - 1, 10);
    expect(res.change.paid!.twelve_months).toBeNull();
    expect(res.points.map((p) => p.ipc_total)).toEqual([100, 101, 102, 103, 104]);
    expect(res.points[4]!.ipc_food).toBeCloseTo(105, 10);
  });

  it("leaves out a month whose matched products carry under 30 % of its classified spend", () => {
    const res = withOwnData(() => {
      const ps = ["A", "B", "C", "D", "E"].map((n) => product(n));
      const big = product("BIG");
      buy("2037-01", ps.map((p) => ({ product: p, total: 100 })));
      buy("2037-02", [...ps.map((p) => ({ product: p, total: 120 })), { product: big, total: 5000 }]);
      ipc(MONTHS.slice(0, 2), [100, 101], [100, 101]);
    });
    expect(res.points[1]).toMatchObject({ paid: null, matched_products: 5 });
    expect(res.points[1]!.matched_share).toBeCloseTo(600 / 5600, 10);
  });

  it("prices paid net of the line discount and list at the printed total", () => {
    const res = withOwnData(() => {
      const ps = ["A", "B", "C", "D", "E"].map((n) => product(n));
      buy("2037-01", ps.map((p) => ({ product: p, total: 100 })));
      buy("2037-02", ps.map((p, i) => ({ product: p, total: 100, discount: i === 0 ? 50 : 0 })));
      ipc(MONTHS.slice(0, 2), [100, 101], [100, 101]);
    });
    expect(res.points[1]!.paid).toBeCloseTo(100 * geo([0.5, 1, 1, 1, 1]), 10);
    expect(res.points[1]!.list).toBeCloseTo(100, 10);
  });

  it("leaves a product out of the months around one it was free in", () => {
    const res = withOwnData(() => {
      const ps = ["A", "B", "C", "D", "E"].map((n) => product(n));
      const free = product("FREE", "l");
      alias(free, "7800000000011", 1000);
      alias(free, "7800000000012", 800);
      const others = (total: number) => ps.map((p) => ({ product: p, total }));
      buy("2037-01", [...others(100), { product: free, total: 100, barcode: "7800000000011" }]);
      buy("2037-02", [...others(110), { product: free, total: 100, discount: 100, barcode: "7800000000011" }]);
      buy("2037-03", [...others(121), { product: free, total: 120, barcode: "7800000000012" }]);
      ipc(MONTHS.slice(0, 3), [100, 101, 102], [100, 101, 102]);
    });
    expect(res.points.map((p) => p.matched_products)).toEqual([null, 5, 5]);
    expect(res.points[2]!.paid).toBeCloseTo(121, 10);
    // Compared with the last month it was paid for.
    expect(res.movers.find((m) => m.name === "vitest-infl FREE")).toMatchObject({ first_month: "2037-01", latest_month: "2037-03", previous_month: null });
    expect(res.shrink_hints).toMatchObject([{ from_month: "2037-01", from_price: 100, to_price: 120 }]);
  });

  it("prices a weighed product per kilo and a configured package per content", () => {
    const res = withOwnData(() => {
      const ps = ["A", "B", "C", "D"].map((n) => product(n));
      const cheese = product("cheese", "kg");
      const milk = product("milk", "l");
      alias(milk, "7800000000001", 1000);
      alias(milk, "7800000000002", 800);
      buy("2037-01", [
        ...ps.map((p) => ({ product: p, total: 100 })),
        { product: cheese, total: 1000, qty: "0.500", kg: true },
        { product: milk, total: 1000, barcode: "7800000000001" },
      ]);
      buy("2037-02", [
        ...ps.map((p) => ({ product: p, total: 100 })),
        { product: cheese, total: 2200, qty: "1.000", kg: true },
        { product: milk, total: 1000, barcode: "7800000000002" },
      ]);
      ipc(MONTHS.slice(0, 2), [100, 101], [100, 101]);
    });
    // Cheese 2000 → 2200 per kg; milk 1000 → 1250 per litre (the same pack price for 800 ml).
    expect(res.points[1]!.paid).toBeCloseTo(100 * geo([1, 1, 1, 1, 1.1, 1.25]), 10);
    const milk = res.movers.find((m) => m.name === "vitest-infl milk")!;
    expect(milk).toMatchObject({ basis: "normalized", base_unit: "l" });
    expect(milk.first_price).toBeCloseTo(1000, 10);
    expect(milk.latest_price).toBeCloseTo(1250, 10);
    expect(res.shrink_hints).toEqual([
      expect.objectContaining({ name: "vitest-infl milk", from_content: 1000, to_content: 800, from_price: 1000, to_price: 1000 }),
    ]);
    expect(res.shrink_hints[0]!.unit_change).toBeCloseTo(0.25, 10);
  });

  it("gives no shrink hint when the smaller package is cheaper per unit too", () => {
    const res = withOwnData(() => {
      const p = product("flour", "g");
      alias(p, "7800000000011", 1000);
      alias(p, "7800000000012", 800);
      buy("2037-01", [{ product: p, total: 1000, barcode: "7800000000011" }]);
      buy("2037-02", [{ product: p, total: 700, barcode: "7800000000012" }]);
    });
    expect(res.shrink_hints).toEqual([]);
  });

  it("lists a product with unknown, possibly different sizes and prices one with no stated size per package", () => {
    const res = withOwnData(() => {
      const mixed = product("mixed", "g");
      alias(mixed, "7800000000021", 500);
      const bare = product("bare", "g");
      buy("2037-01", [
        { product: mixed, total: 100, barcode: "7800000000021" },
        { product: mixed, total: 100 },
        { product: bare, total: 300 },
      ]);
      buy("2037-02", [{ product: bare, total: 330 }]);
    });
    expect(res.excluded).toEqual([{ product_id: expect.any(Number), name: "vitest-infl mixed", reason: "unknown_sizes" }]);
    expect(res.movers).toEqual([expect.objectContaining({ name: "vitest-infl bare", basis: "package", first_price: 300, latest_price: 330 })]);
  });

  it("rebases everything to the first month all inputs share and ends at the last", () => {
    const res = withOwnData(() => {
      const ps = ["A", "B", "C", "D", "E"].map((n) => product(n));
      for (const [i, m] of MONTHS.entries()) buy(m, ps.map((p) => ({ product: p, total: 100 + 10 * i })));
      // Food starts in February, the total IPC stops in April.
      ipc(MONTHS.slice(0, 4), [100, 102, 104, 106], null);
      for (const [i, m] of MONTHS.slice(1).entries()) {
        db.prepare(`INSERT INTO ipc_division_monthly (division, date, ipc_index) VALUES ('01', ?, ?)`).run(`${m}-01`, 50 + i);
      }
    });
    expect(res.points.map((p) => p.month)).toEqual(["2037-02", "2037-03", "2037-04"]);
    expect(res.points[0]).toMatchObject({ paid: 100, ipc_total: 100, ipc_food: 100 });
    expect(res.points[2]!.paid).toBeCloseTo((130 / 110) * 100, 10);
    expect(res.points[2]!.ipc_total).toBeCloseTo((106 / 102) * 100, 10);
    expect(res.points[2]!.ipc_food).toBeCloseTo((52 / 50) * 100, 10);
  });

  it("says when the food IPC is not synced and draws the rest", () => {
    const res = withOwnData(() => {
      const ps = ["A", "B", "C", "D", "E"].map((n) => product(n));
      buy("2037-01", ps.map((p) => ({ product: p, total: 100 })));
      buy("2037-02", ps.map((p) => ({ product: p, total: 100 })));
      ipc(MONTHS.slice(0, 2), [100, 101], null);
    });
    expect(res.ipc_food_status).toBe("not_synced");
    expect(res.points.map((p) => p.ipc_food)).toEqual([null, null]);
    expect(res.change.ipc_food).toBeNull();
    expect(res.points[1]!.paid).toBeCloseTo(100, 10);
  });

  it("reports unclassified spend and an empty catalog", () => {
    const res = withOwnData(() => {
      buy("2037-01", []);
      db.prepare(
        `INSERT INTO grocery_receipt_items (receipt_id, position, description, qty, qty_unit, unit_price_clp, total_clp)
         VALUES ((SELECT MAX(id) FROM grocery_receipts), 0, 'VITEST LOOSE', '1', 'un', 900, 900)`
      ).run();
    });
    expect(res.status).toBe("no_receipts");
    expect(res.unclassified).toEqual({ spend: 900, share: 1 });
  });
});
