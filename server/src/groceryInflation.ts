/**
 * The owner's grocery inflation: a monthly index of the products the receipts price, against the
 * total IPC and the food IPC (docs/history/grocery-inflation-plan.md, wave G).
 *
 * - **A product's monthly price** is a unit value: Σ paid ÷ Σ quantity over its lines of the
 *   month (the spend-weighted harmonic mean of the line prices), unrounded. Paid = line total less
 *   the line's discount; list = line total. Receipt-level discounts (Mi Club, coupons) are no
 *   product's price and stay out. A month a product was free has no price for it, as if it had not
 *   been bought.
 * - **Its quantity basis is chosen per product, never per month**, so a month's relative never
 *   compares a price per kilo with a price per package: `normalized` when every line has a
 *   canonical quantity (a weighed line's kilos on a mass product, a package line's count × its
 *   alias content; a count product's unconfigured alias is a package of 1), else `package` when
 *   every line is a package line and no alias states a content (one unknown size, as the product
 *   page assumes), else the product is left out and listed.
 * - **Chained Jevons**: each month's relative is the geometric mean of the matched products'
 *   price relatives against the PREVIOUS CALENDAR MONTH, unweighted; spend enters only the unit
 *   values and the coverage test. A month counts when at least `MIN_MATCHED_PRODUCTS` products
 *   match and carry at least `MIN_MATCHED_SHARE` of its classified spend; otherwise it is null and
 *   the chain holds its level. A product bought two months apart matches in neither month, so a
 *   move across a gap is lost (never bridged).
 * - **Window**: from the first month the basket, the total IPC and the food IPC (when synced) all
 *   have, rebased to 100 there, to the last month they all have (IPC lags about a month).
 *
 * Read on request, not cached: the receipts are small and the page asks rarely.
 */
import { db } from "./db.js";
import { CANONICAL_FACTOR, GROCERY_ITEM_ALIAS_JOIN_SQL, UNIT_DIMENSION } from "./groceryProducts.js";
import type { GroceryBaseUnit } from "nw-tracker-contracts/requests/groceries";
import type {
  GroceryInflationChange,
  GroceryInflationExcluded,
  GroceryInflationMover,
  GroceryInflationPoint,
  GroceryInflationResponse,
  GroceryShrinkHint,
} from "nw-tracker-contracts/dto/groceries";
import { IPC_FOOD_DIVISION } from "./bcentralSeries.js";
import { nextIpcMonth } from "./ipcSeries.js";
import { requireAt, yearMonthNumbers } from "./requireAt.js";

export const MIN_MATCHED_PRODUCTS = 5;
export const MIN_MATCHED_SHARE = 0.3;
/** Movers listed on each side (the largest rises, the largest falls). */
const MOVERS_PER_SIDE = 5;
/** A smaller package at a package price no more than this below the larger one's is a shrink hint. */
const SHRINK_PRICE_TOLERANCE = 0.02;

type ItemRow = {
  product_id: number | null;
  month: string;
  qty: string;
  qty_unit: string;
  total_clp: number;
  discount_clp: number;
  alias_content: number | null;
};

type ProductRow = { id: number; name: string; base_unit: GroceryBaseUnit };

type Basis = "normalized" | "package";

type ProductLine = { month: string; qty: number; paid: number; list: number; content: number | null; weighed: boolean };

type MonthValue = { paidSum: number; listSum: number; qtySum: number };

type PricedProduct = {
  product: ProductRow;
  basis: Basis;
  /**
   * Month → unit values per canonical unit (normalized) or per package, at the price paid and
   * the list price, and what was paid for the product that month.
   */
  months: Map<string, { paid: number; list: number; spend: number }>;
};

function lineQuantity(line: ProductLine, basis: Basis, baseUnit: GroceryBaseUnit): number {
  if (basis === "package") return line.qty;
  if (line.weighed) return line.qty * 1000; // kilos → grams; only mass products reach here
  const content = UNIT_DIMENSION[baseUnit] === "count" ? (line.content ?? 1) : line.content;
  if (content == null) throw new Error("normalized basis on a line with no content");
  return line.qty * content;
}

function chooseBasis(product: ProductRow, lines: readonly ProductLine[]): Basis | GroceryInflationExcluded["reason"] {
  const mass = UNIT_DIMENSION[product.base_unit] === "mass";
  const count = UNIT_DIMENSION[product.base_unit] === "count";
  if (lines.some((l) => l.weighed) && !mass) return "weighed_without_mass";
  if (lines.every((l) => l.weighed || count || l.content != null)) return "normalized";
  if (lines.every((l) => !l.weighed && l.content == null)) return "package";
  return "unknown_sizes";
}

function loadItems(): { items: ItemRow[]; products: Map<number, ProductRow> } {
  const items = db
    .prepare(
      `SELECT i.product_id, substr(r.purchased_at, 1, 7) AS month, i.qty, i.qty_unit,
              i.total_clp, i.discount_clp, a.content AS alias_content
       FROM grocery_receipt_items i
       JOIN grocery_receipts r ON r.id = i.receipt_id
       ${GROCERY_ITEM_ALIAS_JOIN_SQL}
       ORDER BY r.purchased_at, i.position`
    )
    .all() as ItemRow[];
  const products = new Map(
    (db.prepare(`SELECT id, name, base_unit FROM grocery_products`).all() as ProductRow[]).map((p) => [p.id, p] as const)
  );
  return { items, products };
}

function priceProducts(
  items: readonly ItemRow[],
  products: ReadonlyMap<number, ProductRow>
): { priced: PricedProduct[]; excluded: GroceryInflationExcluded[] } {
  const linesByProduct = new Map<number, ProductLine[]>();
  for (const it of items) {
    if (it.product_id == null) continue;
    const qty = Number(it.qty);
    if (!(qty > 0)) throw new Error(`grocery item of product ${it.product_id}: quantity «${it.qty}» is not positive`);
    const line: ProductLine = {
      month: it.month,
      qty,
      paid: it.total_clp - it.discount_clp,
      list: it.total_clp,
      content: it.alias_content,
      weighed: it.qty_unit === "kg",
    };
    const list = linesByProduct.get(it.product_id);
    if (list) list.push(line);
    else linesByProduct.set(it.product_id, [line]);
  }
  const priced: PricedProduct[] = [];
  const excluded: GroceryInflationExcluded[] = [];
  for (const [productId, lines] of linesByProduct) {
    const product = products.get(productId);
    if (!product) throw new Error(`grocery item stamped with unknown product ${productId}`);
    const basis = chooseBasis(product, lines);
    if (basis !== "normalized" && basis !== "package") {
      excluded.push({ product_id: productId, name: product.name, reason: basis });
      continue;
    }
    const byMonth = new Map<string, MonthValue>();
    for (const l of lines) {
      const q = lineQuantity(l, basis, product.base_unit);
      const m = byMonth.get(l.month) ?? { paidSum: 0, listSum: 0, qtySum: 0 };
      m.paidSum += l.paid;
      m.listSum += l.list;
      m.qtySum += q;
      byMonth.set(l.month, m);
    }
    const months = new Map<string, { paid: number; list: number; spend: number }>();
    for (const [month, v] of byMonth) {
      // Nothing paid for it that month (every line fully discounted): no price paid to compare.
      if (v.paidSum <= 0) continue;
      months.set(month, { paid: v.paidSum / v.qtySum, list: v.listSum / v.qtySum, spend: v.paidSum });
    }
    priced.push({ product, basis, months });
  }
  excluded.sort((a, b) => a.name.localeCompare(b.name));
  return { priced, excluded };
}

function previousMonth(month: string): string {
  const [y, m] = yearMonthNumbers(month, "grocery month");
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, "0")}`;
}

function monthsFrom(first: string, last: string): string[] {
  const out: string[] = [];
  for (let d = `${first}-01`; d <= `${last}-01`; d = nextIpcMonth(d)) out.push(d.slice(0, 7));
  return out;
}

function loadIpc(sql: string, ...args: string[]): Map<string, number> {
  return new Map(
    (db.prepare(sql).all(...args) as { date: string; ipc_index: number }[]).map((r) => [r.date.slice(0, 7), r.ipc_index] as const)
  );
}

function changeOf(levels: readonly number[]): GroceryInflationChange {
  const last = levels[levels.length - 1];
  const first = levels[0];
  if (last == null || first == null) throw new Error("change of an empty series");
  const yearAgo = levels.length >= 13 ? levels[levels.length - 13] : undefined;
  return { cumulative: last / first - 1, twelve_months: yearAgo == null ? null : last / yearAgo - 1 };
}

/** Per-base-unit display price of a unit value (per canonical unit → per base unit). */
function displayPrice(p: PricedProduct, unitValue: number): number {
  return p.basis === "normalized" ? unitValue * CANONICAL_FACTOR[p.product.base_unit] : unitValue;
}

function buildMovers(priced: readonly PricedProduct[]): GroceryInflationMover[] {
  const all: GroceryInflationMover[] = [];
  for (const p of priced) {
    const months = [...p.months.keys()].sort();
    if (months.length < 2) continue;
    const at = (m: string) => {
      const v = p.months.get(m);
      if (v == null) throw new Error(`no price for ${p.product.name} in ${m}`);
      return displayPrice(p, v.paid);
    };
    const first = requireAt(months, 0, "mover months");
    const latest = requireAt(months, months.length - 1, "mover months");
    const previous = months.length >= 3 ? requireAt(months, months.length - 2, "mover months") : null;
    all.push({
      product_id: p.product.id,
      name: p.product.name,
      basis: p.basis,
      base_unit: p.product.base_unit,
      first_month: first,
      first_price: at(first),
      latest_month: latest,
      latest_price: at(latest),
      change: at(latest) / at(first) - 1,
      previous_month: previous,
      previous_price: previous == null ? null : at(previous),
      last_change: previous == null ? null : at(latest) / at(previous) - 1,
    });
  }
  const byChange = all.sort((a, b) => b.change - a.change || a.name.localeCompare(b.name));
  const rises = byChange.filter((m) => m.change > 0).slice(0, MOVERS_PER_SIDE);
  const falls = byChange.filter((m) => m.change < 0).slice(-MOVERS_PER_SIDE);
  return [...rises, ...falls];
}

/**
 * A package that shrank: two contents of one product, the smaller first bought after the larger,
 * at a package price no lower (within `SHRINK_PRICE_TOLERANCE`) than the larger one's last month.
 */
function buildShrinkHints(items: readonly ItemRow[], products: ReadonlyMap<number, ProductRow>): GroceryShrinkHint[] {
  type Size = { firstMonth: string; byMonth: Map<string, { paid: number; qty: number }> };
  const sizesByProduct = new Map<number, Map<number, Size>>();
  for (const it of items) {
    if (it.product_id == null || it.qty_unit === "kg") continue;
    const product = products.get(it.product_id);
    if (!product) throw new Error(`grocery item stamped with unknown product ${it.product_id}`);
    const content = it.alias_content ?? (UNIT_DIMENSION[product.base_unit] === "count" ? 1 : null);
    if (content == null) continue;
    const sizes = sizesByProduct.get(it.product_id) ?? new Map<number, Size>();
    sizesByProduct.set(it.product_id, sizes);
    const size = sizes.get(content) ?? { firstMonth: it.month, byMonth: new Map() };
    sizes.set(content, size);
    if (it.month < size.firstMonth) size.firstMonth = it.month;
    const m = size.byMonth.get(it.month) ?? { paid: 0, qty: 0 };
    m.paid += it.total_clp - it.discount_clp;
    m.qty += Number(it.qty);
    size.byMonth.set(it.month, m);
  }
  const hints: GroceryShrinkHint[] = [];
  for (const [productId, sizes] of sizesByProduct) {
    const ordered = [...sizes.entries()].sort((a, b) => a[1].firstMonth.localeCompare(b[1].firstMonth) || b[0] - a[0]);
    const product = products.get(productId);
    if (!product) throw new Error(`grocery item stamped with unknown product ${productId}`);
    for (let i = 1; i < ordered.length; i++) {
      const [fromContent, from] = requireAt(ordered, i - 1, "package sizes");
      const [toContent, to] = requireAt(ordered, i, "package sizes");
      if (!(toContent < fromContent) || to.firstMonth <= from.firstMonth) continue;
      // The larger package's last month paid for before (or as) the smaller one arrived.
      const fromMonth = [...from.byMonth].filter(([m, v]) => m <= to.firstMonth && v.paid > 0).map(([m]) => m).sort().pop();
      if (fromMonth == null) continue; // only ever free: no price to compare
      const fromAgg = from.byMonth.get(fromMonth);
      const toAgg = to.byMonth.get(to.firstMonth);
      if (!fromAgg || !toAgg) throw new Error(`shrink hint of ${product.name}: no month to compare`);
      const fromPrice = fromAgg.paid / fromAgg.qty;
      const toPrice = toAgg.paid / toAgg.qty;
      if (toPrice < fromPrice * (1 - SHRINK_PRICE_TOLERANCE)) continue;
      hints.push({
        product_id: productId,
        name: product.name,
        base_unit: product.base_unit,
        from_content: fromContent,
        to_content: toContent,
        from_price: fromPrice,
        to_price: toPrice,
        from_month: fromMonth,
        to_month: to.firstMonth,
        unit_change: toPrice / toContent / (fromPrice / fromContent) - 1,
      });
    }
  }
  return hints.sort((a, b) => b.unit_change - a.unit_change || a.name.localeCompare(b.name));
}

export function groceryInflation(): GroceryInflationResponse {
  const { items, products } = loadItems();
  const { priced, excluded } = priceProducts(items, products);
  const movers = buildMovers(priced);
  const shrinkHints = buildShrinkHints(items, products);
  const ipcTotal = loadIpc(`SELECT date, ipc_index FROM ipc_daily ORDER BY date`);
  const ipcFood = loadIpc(
    `SELECT date, ipc_index FROM ipc_division_monthly WHERE division = ? ORDER BY date`,
    IPC_FOOD_DIVISION
  );
  const foodStatus = ipcFood.size === 0 ? "not_synced" : "ok";
  const coverageRule = { min_products: MIN_MATCHED_PRODUCTS, min_share: MIN_MATCHED_SHARE };

  const spendByMonth = new Map<string, { classified: number; unclassified: number }>();
  for (const it of items) {
    const s = spendByMonth.get(it.month) ?? { classified: 0, unclassified: 0 };
    if (it.product_id == null) s.unclassified += it.total_clp - it.discount_clp;
    else s.classified += it.total_clp - it.discount_clp;
    spendByMonth.set(it.month, s);
  }
  const classifiedMonths = [...spendByMonth.entries()].filter(([, s]) => s.classified > 0).map(([m]) => m).sort();
  const unclassifiedOver = (months: readonly string[]) => {
    let un = 0;
    let all = 0;
    for (const m of months) {
      const s = spendByMonth.get(m);
      if (!s) continue;
      un += s.unclassified;
      all += s.unclassified + s.classified;
    }
    return { spend: un, share: all > 0 ? un / all : 0 };
  };
  const empty = (status: "no_receipts" | "no_overlap"): GroceryInflationResponse => ({
    status,
    ipc_food_status: foodStatus,
    points: [],
    change: { paid: null, list: null, ipc_total: null, ipc_food: null },
    coverage_rule: coverageRule,
    movers,
    shrink_hints: shrinkHints,
    excluded,
    unclassified: unclassifiedOver([...spendByMonth.keys()]),
  });
  if (classifiedMonths.length === 0) return empty("no_receipts");

  if (ipcTotal.size === 0) return empty("no_overlap");
  // Each input's months are sorted (the queries order by date, the receipts' months are sorted).
  const ranges = [classifiedMonths, [...ipcTotal.keys()], ...(foodStatus === "ok" ? [[...ipcFood.keys()]] : [])];
  const start = ranges.map((r) => requireAt(r, 0, "inflation input")).reduce((a, b) => (a > b ? a : b));
  const end = ranges.map((r) => requireAt(r, r.length - 1, "inflation input")).reduce((a, b) => (a < b ? a : b));
  if (start > end) return empty("no_overlap");
  const months = monthsFrom(start, end);

  const ipcAt = (series: ReadonlyMap<string, number>, m: string, what: string) => {
    const v = series.get(m);
    if (v == null) throw new Error(`${what}: no index for ${m} inside its own range`);
    return v;
  };
  const totalBase = ipcAt(ipcTotal, start, "IPC");
  const foodBase = foodStatus === "ok" ? ipcAt(ipcFood, start, "food IPC") : null;

  const foodLevels: number[] = [];
  let paidLevel = 100;
  let listLevel = 100;
  const paidLevels: number[] = [];
  const listLevels: number[] = [];
  const points: GroceryInflationPoint[] = months.map((month, i) => {
    const spend = spendByMonth.get(month) ?? { classified: 0, unclassified: 0 };
    const allSpend = spend.classified + spend.unclassified;
    const unclassifiedShare = allSpend > 0 ? spend.unclassified / allSpend : 0;
    let matchedProducts: number | null = null;
    let matchedShare: number | null = null;
    let covered = i === 0;
    if (i > 0) {
      const prev = previousMonth(month);
      let logPaid = 0;
      let logList = 0;
      let matchedSpend = 0;
      let n = 0;
      for (const p of priced) {
        const now = p.months.get(month);
        const before = p.months.get(prev);
        if (now == null || before == null) continue;
        logPaid += Math.log(now.paid / before.paid);
        logList += Math.log(now.list / before.list);
        matchedSpend += now.spend;
        n++;
      }
      matchedProducts = n;
      matchedShare = spend.classified > 0 ? matchedSpend / spend.classified : 0;
      covered = n >= MIN_MATCHED_PRODUCTS && matchedShare >= MIN_MATCHED_SHARE;
      if (covered) {
        paidLevel *= Math.exp(logPaid / n);
        listLevel *= Math.exp(logList / n);
      }
    }
    paidLevels.push(paidLevel);
    listLevels.push(listLevel);
    const food = foodBase == null ? null : (ipcAt(ipcFood, month, "food IPC") / foodBase) * 100;
    if (food != null) foodLevels.push(food);
    return {
      month,
      paid: covered ? paidLevel : null,
      list: covered ? listLevel : null,
      ipc_total: (ipcAt(ipcTotal, month, "IPC") / totalBase) * 100,
      ipc_food: food,
      matched_products: matchedProducts,
      matched_share: matchedShare,
      unclassified_share: unclassifiedShare,
    };
  });

  return {
    status: "ok",
    ipc_food_status: foodStatus,
    points,
    change: {
      paid: changeOf(paidLevels),
      list: changeOf(listLevels),
      ipc_total: changeOf(points.map((p) => p.ipc_total)),
      ipc_food: foodBase == null ? null : changeOf(foodLevels),
    },
    coverage_rule: coverageRule,
    movers,
    shrink_hints: shrinkHints,
    excluded,
    unclassified: unclassifiedOver(months),
  };
}
