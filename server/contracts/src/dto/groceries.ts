/** DTOs for /api/groceries/* (server: groceryProducts.ts). */

export type UnclassifiedGroup = {
  store_chain: string;
  barcode: string | null;
  description: string;
  occurrences: number;
  last_seen: string;
  qty_unit: string;
  last_unit_price_clp: number; // convention-ok: a grocery receipt's printed pesos
  total_spent_clp: number; // convention-ok: a grocery receipt's printed pesos
  suggestions: { product_id: number; product_name: string; via: string; score: number }[];
};

export type GroceryProductRow = {
  id: number;
  name: string;
  base_unit: string;
  alias_count: number;
  purchase_count: number;
  last_purchased_at: string | null;
  last_effective_unit_price_clp: number | null; // convention-ok: a grocery receipt's printed pesos
};

/** Document that owns a receipt row — the `store.receipt` document kinds (server/contracts). */
export type GroceryReceiptSource = "email" | "pdf" | "photo";

export type GroceryReceiptRow = {
  id: number;
  purchased_at: string;
  source: GroceryReceiptSource;
  store_chain: string;
  branch: string;
  city: string | null;
  total_clp: number; // convention-ok: a grocery receipt's printed pesos
  card_paid_clp: number; // convention-ok: a grocery receipt's printed pesos
  payments: { method: string; amount_clp: number }[]; // convention-ok: a grocery receipt's printed pesos
  /** Card-line outcome: pending_branch = flagged, waiting for the bank's own line to pair it. */
  card_line_status: "created" | "covered" | "pending_branch" | "matched" | null;
  item_count: number;
  classified_count: number;
};

export type GroceryReceiptItemRow = {
  id: number;
  position: number;
  barcode: string | null;
  description: string;
  qty: string;
  qty_unit: string;
  unit_price_clp: number; // convention-ok: a grocery receipt's printed pesos
  total_clp: number; // convention-ok: a grocery receipt's printed pesos
  discount_clp: number; // convention-ok: a grocery receipt's printed pesos
  /** What the line cost: total − discount. */
  line_total_clp: number; // convention-ok: a grocery receipt's printed pesos
  product_id: number | null;
  product_name: string | null;
  product_source: string | null;
};

export type ProductHistoryRow = {
  purchased_at: string;
  store_chain: string;
  branch: string;
  city: string | null;
  description: string;
  qty: string;
  qty_unit: string;
  unit_price_clp: number; // convention-ok: a grocery receipt's printed pesos
  effective_unit_price_clp: number; // convention-ok: a grocery receipt's printed pesos
  total_clp: number; // convention-ok: a grocery receipt's printed pesos
  discount_clp: number; // convention-ok: a grocery receipt's printed pesos
  /** What the line cost: total − discount. */
  line_total_clp: number; // convention-ok: a grocery receipt's printed pesos
  brand_name: string | null;
  normalized_unit_price_clp: number | null; // convention-ok: a grocery receipt's printed pesos
};

export type GroceriesSummary = {
  unclassified: UnclassifiedGroup[];
  products: GroceryProductRow[];
  receipts: GroceryReceiptRow[];
};

export type GroceryBaseUnit = "un" | "g" | "kg" | "ml" | "l" | "m";

export type GroceryProductAliasConfigRow = {
  id: number;
  store_chain: string;
  barcode: string | null;
  description: string | null;
  sample_description: string | null;
  last_seen: string | null;
  purchase_count: number;
  brand_id: number | null;
  brand_name: string | null;
  /** Canonical small-unit content (g/ml/m); null = unconfigured. */
  content: number | null;
};

export type GroceryProductDetail = {
  id: number;
  name: string;
  base_unit: GroceryBaseUnit;
  aliases: GroceryProductAliasConfigRow[];
};

export type GroceryBrandRow = { id: number; name: string; alias_count: number };

/**
 * `GET /api/groceries/inflation` (server: groceryInflation.ts). Prices are the receipts' own
 * pesos: groceries are not converted to the display unit.
 */
export type GroceryInflationPoint = {
  /** YYYY-MM. */
  month: string;
  /**
   * The basket index at the price paid (line total less the line's discount), chained Jevons,
   * 100 at the first month; null in a month the coverage rule leaves out (the chain holds its
   * level across it).
   */
  paid: number | null;
  /** The same index at the printed list price. */
  list: number | null;
  /** Total IPC, 100 at the first month. */
  ipc_total: number;
  /** Food IPC (division 01), 100 at the first month; null while it is not synced. */
  ipc_food: number | null;
  /** Products priced in both this month and the previous calendar month (null on the first). */
  matched_products: number | null;
  /** Their share of the month's classified spend, 0–1 (null on the first month). */
  matched_share: number | null;
  /** Share of the month's spend on lines no product classifies, 0–1. */
  unclassified_share: number;
};

export type GroceryInflationChange = {
  /** Last level over the first, minus one (the basket's held level when its last month is out). */
  cumulative: number;
  /** Over the level 12 months before the last month; null with less than 13 months. */
  twelve_months: number | null;
};

export type GroceryInflationMover = {
  product_id: number;
  name: string;
  /** `normalized`: price per the product's base unit; `package`: price per package. */
  basis: "normalized" | "package";
  /** The product's base unit (the price is per one of it under `normalized`). */
  base_unit: string;
  first_month: string;
  first_price: number;
  latest_month: string;
  latest_price: number;
  /** latest / first − 1. */
  change: number;
  /** The month bought before the latest one, and the change from it; null with two months. */
  previous_month: string | null;
  previous_price: number | null;
  last_change: number | null;
};

export type GroceryShrinkHint = {
  product_id: number;
  name: string;
  base_unit: string;
  /** Contents in the base unit's dimension, canonical small unit (g, ml, m, un). */
  from_content: number;
  to_content: number;
  /** Package prices paid: the larger package's last month, the smaller one's first month. */
  from_price: number;
  to_price: number;
  from_month: string;
  to_month: string;
  /** The change in the price per unit across the switch. */
  unit_change: number;
};

export type GroceryInflationExcluded = {
  product_id: number;
  name: string;
  /** `unknown_sizes`: package sizes unknown and possibly different; `weighed_without_mass`: a weighed line on a product whose base unit is not a mass. */
  reason: "unknown_sizes" | "weighed_without_mass";
};

export type GroceryInflationResponse = {
  /** `ok`; `no_receipts`: no classified purchase; `no_overlap`: no month all inputs share. */
  status: "ok" | "no_receipts" | "no_overlap";
  /** `not_synced` while the food IPC table holds no month. */
  ipc_food_status: "ok" | "not_synced";
  points: GroceryInflationPoint[];
  change: {
    paid: GroceryInflationChange | null;
    list: GroceryInflationChange | null;
    ipc_total: GroceryInflationChange | null;
    ipc_food: GroceryInflationChange | null;
  };
  /** The coverage rule: at least `min_products` matched products carrying `min_share` of the spend. */
  coverage_rule: { min_products: number; min_share: number };
  movers: GroceryInflationMover[];
  shrink_hints: GroceryShrinkHint[];
  excluded: GroceryInflationExcluded[];
  /** Spend on unclassified lines over the window, in pesos, and its share of all spend. */
  unclassified: { spend: number; share: number };
};
