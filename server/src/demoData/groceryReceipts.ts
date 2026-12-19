/**
 * The demo person's supermarket receipts (`Person.groceryReceipts`): each Lider or Jumbo charge his
 * Chilean cards' statements bill inside the window left a receipt — Lider mails a Boleta Digital
 * (source `email`), Jumbo hands a paper one he photographs (source `photo`). Each is sent through
 * the `store.receipt` import (`applyStoreReceipt`), as the ingest service sends a parsed one, so
 * the groceries page reads them like real ones: Jumbo's receipt pairs with its card line, Lider's,
 * paid with a bank card (not the Lider card), stays items only.
 *
 * A receipt's items are drawn from a small catalog at prices that follow the UF from the window's
 * first month, and add up to the card charge exactly: unit items first, then one weighed item (fruit,
 * meat) whose kilos take the rest, priced per kilo. Most of the catalog is then classified into
 * products (one product per item across both chains, kilo products in kg), leaving a few names for
 * the cleaning workbench.
 *
 * The prices tell a story for the groceries page's inflation tile (`STORY`): coffee and avocados
 * climb well above the UF, the oil jumps once, rice gets cheaper, and the tuna can shrinks from
 * 160 g to 140 g at the same price — a new barcode merged into the same product, contents set, so
 * the page names it a smaller package. The story is a function of the item and the month only: it
 * draws nothing, so the streams below never move.
 *
 * Deterministic: each receipt draws from its own stream (`stream(seed, "grocery|<chain>|<day>|<n>")`).
 */
import { storeReceiptKind, type StoreReceiptItem } from "nw-tracker-contracts";
import { applyStoreReceipt } from "../storeReceiptApply.js";
import {
  classifyGroceryGroups,
  groceryProductDetail,
  updateGroceryAliasConfig,
  updateGroceryProductBaseUnit,
} from "../groceryProducts.js";
import { monthOf, monthsBetween, type Ymd } from "./person.js";
import type { MarketReader } from "./market.js";
import { stream, type Rng } from "./rng.js";
import type { Ledger } from "./simulate.js";

type Chain = "lider" | "jumbo";

/** The card merchant each chain's charges print (`simulate.ts`'s supermarket pool). */
const CHAIN_MERCHANT: Record<Chain, string> = { lider: "LIDER EXPRESS", jumbo: "JUMBO" };

const CHAIN_STORE: Record<Chain, { branch: string; city: string }> = {
  lider: { branch: "AV. PROVIDENCIA 1990", city: "PROVIDENCIA" },
  jumbo: { branch: "AV. FRANCISCO BILBAO 4144", city: "LAS CONDES" },
};

/** How each chain's receipt names a card charge (the payment leg the parsers read). */
const CHAIN_PAYMENT: Record<Chain, string> = { lider: "tbk_credito", jumbo: "t_credito" };

const CHAIN_PROMO: Record<Chain, string> = { lider: "DCTO LIDER", jumbo: "DESCUENTO JUMBO" };

type CatalogItem = {
  product: string;
  /** How each chain prints it. */
  lider: string;
  jumbo: string;
  /** Pesos per unit, or per kilo for a weighed item, in the receipt window's first month. */
  price: number;
  weighed?: true;
  /** Left out of the classification: the workbench's unclassified names. */
  unclassified?: true;
  /** Grams per package, set on the product's aliases (the shrinking can). */
  contentG?: number;
  /** From `fromMonth` months into the window the package shrinks: a new print and barcode, same price. */
  shrink?: { fromMonth: number; lider: string; jumbo: string; contentG: number };
};

const CATALOG: CatalogItem[] = [
  { product: "Leche entera 1 L", lider: "LECHE ENTERA 1L", jumbo: "LECHE ENTERA COLUN 1 LT", price: 1_090 },
  { product: "Yogur natural 1 kg", lider: "YOGUR NATURAL 1KG", jumbo: "YOGHURT NATURAL 1 KG", price: 2_390 },
  { product: "Queso gauda laminado 250 g", lider: "QUESO GAUDA LAM 250G", jumbo: "QUESO GAUDA LAMINADO 250G", price: 3_290 },
  { product: "Mantequilla 250 g", lider: "MANTEQUILLA 250G", jumbo: "MANTEQUILLA SIN SAL 250 G", price: 2_690 },
  { product: "Huevos 12 un", lider: "HUEVOS BCO 12UN", jumbo: "HUEVOS BLANCOS X12", price: 3_490 },
  { product: "Pan de molde integral", lider: "PAN MOLDE INTEGRAL", jumbo: "PAN MOLDE INTEGRAL 750G", price: 2_590 },
  { product: "Arroz grado 1 1 kg", lider: "ARROZ G1 1KG", jumbo: "ARROZ GRADO 1 1 KG", price: 1_490 },
  { product: "Spaghetti 400 g", lider: "SPAGHETTI N5 400G", jumbo: "TALLARIN SPAGHETTI 400G", price: 990 },
  { product: "Salsa de tomate 200 g", lider: "SALSA TOMATE 200G", jumbo: "SALSA DE TOMATE 200 G", price: 590 },
  { product: "Aceite maravilla 1 L", lider: "ACEITE MARAVILLA 1L", jumbo: "ACEITE MARAVILLA 1 LT", price: 2_790 },
  {
    product: "Atún en agua",
    lider: "ATUN LOMITO AGUA 160G",
    jumbo: "ATUN LOMITOS AGUA 160G",
    price: 1_690,
    contentG: 160,
    shrink: { fromMonth: 6, lider: "ATUN LOMITO AGUA 140G", jumbo: "ATUN LOMITOS AGUA 140G", contentG: 140 },
  },
  { product: "Café molido 250 g", lider: "CAFE MOLIDO 250G", jumbo: "CAFE GRANO MOLIDO 250G", price: 5_490 },
  { product: "Té 100 bolsitas", lider: "TE CEYLAN 100 BOLS", jumbo: "TE NEGRO 100 UN", price: 2_890 },
  { product: "Avena 750 g", lider: "AVENA TRAD 750G", jumbo: "AVENA INSTANTANEA 750G", price: 1_990 },
  { product: "Agua mineral 1,6 L", lider: "AGUA MIN S/GAS 1.6L", jumbo: "AGUA MINERAL SIN GAS 1,6L", price: 890 },
  { product: "Jugo de naranja 1 L", lider: "JUGO NARANJA 1L", jumbo: "JUGO NARANJA NATURAL 1L", price: 2_190, unclassified: true },
  { product: "Galletas de avena", lider: "GALLETA AVENA 210G", jumbo: "GALLETAS AVENA 210 G", price: 1_390, unclassified: true },
  { product: "Detergente líquido 3 L", lider: "DETERG LIQ 3L", jumbo: "DETERGENTE LIQUIDO 3 LT", price: 8_990 },
  { product: "Papel higiénico 12 rollos", lider: "PAPEL HIG DH 12R", jumbo: "PAPEL HIGIENICO DOBLE HOJA 12", price: 6_490 },
  { product: "Lavaloza 750 ml", lider: "LAVALOZA 750ML", jumbo: "LAVALOZAS CONCENTRADO 750ML", price: 1_890, unclassified: true },
  { product: "Pechuga de pollo", lider: "PECHUGA POLLO DESH", jumbo: "PECHUGA DE POLLO KG", price: 7_490, weighed: true },
  { product: "Posta negra", lider: "POSTA NEGRA VACUNO", jumbo: "POSTA NEGRA KG", price: 11_990, weighed: true },
  { product: "Plátano", lider: "PLATANO GRANEL", jumbo: "PLATANO KG", price: 1_190, weighed: true },
  { product: "Manzana roja", lider: "MANZANA ROJA GRANEL", jumbo: "MANZANA ROJA KG", price: 1_590, weighed: true },
  { product: "Palta Hass", lider: "PALTA HASS GRANEL", jumbo: "PALTA HASS KG", price: 4_990, weighed: true },
  { product: "Tomate", lider: "TOMATE GRANEL", jumbo: "TOMATE LARGA VIDA KG", price: 1_690, weighed: true },
];

/** A synthetic Chilean EAN-13 (prefix 780) with its check digit, stable per catalog row. */
function ean13(index: number): string {
  const body = `780${String(100_000_000 + index * 7_919).padStart(9, "0")}`;
  const sum = [...body].reduce((a, d, i) => a + Number(d) * (i % 2 === 0 ? 1 : 3), 0);
  return `${body}${(10 - (sum % 10)) % 10}`;
}

const BARCODES = new Map(CATALOG.map((c, i) => [c, c.weighed ? null : ean13(i)]));
/** The shrunk package's own barcode (numbered after the catalog, so no row's code moves). */
const SHRUNK_BARCODES = new Map(
  CATALOG.flatMap((c, i) => (c.shrink ? [[c, ean13(CATALOG.length + i)] as const] : []))
);

function requireBarcode(map: ReadonlyMap<CatalogItem, string | null>, c: CatalogItem): string {
  const code = map.get(c);
  if (code == null) throw new Error(`demo: no barcode for ${c.product}`);
  return code;
}

/**
 * Each story product's price against the UF, by months into the window: a steady climb
 * (`perMonth`) or one step (`step` from `fromMonth`). Products not listed follow the UF.
 */
const STORY: Record<string, { perMonth: number } | { step: number; fromMonth: number }> = {
  "Café molido 250 g": { perMonth: 0.025 },
  "Palta Hass": { perMonth: 0.02 },
  "Aceite maravilla 1 L": { step: 0.22, fromMonth: 5 },
  "Arroz grado 1 1 kg": { step: -0.15, fromMonth: 4 },
};

function storyFactor(item: CatalogItem, month: number): number {
  const s = STORY[item.product];
  if (!s) return 1;
  if ("perMonth" in s) return (1 + s.perMonth) ** month;
  return month >= s.fromMonth ? 1 + s.step : 1;
}

/** Whether `item` prints as its shrunk package on `day`. */
function shrunkOn(item: CatalogItem, day: Ymd, p: Prices): boolean {
  return item.shrink != null && monthsBetween(monthOf(p.base), monthOf(day)) >= item.shrink.fromMonth;
}

/** The weighed item's kilos stay within what one buys (0,15–3,5 kg). */
const MIN_KG = 0.15;
const MAX_KG = 3.5;

/** Pesos kept aside for the weighed item before the unit items are drawn. */
const WEIGHED_RESERVE = { min: 1_500, max: 3_500 };

/** The catalog's prices moved by the UF from `base` (the window's first day) to `day`. */
type Prices = { base: Ymd; market: MarketReader };

function priceAt(item: CatalogItem, day: Ymd, p: Prices): number {
  const story = storyFactor(item, monthsBetween(monthOf(p.base), monthOf(day)));
  return Math.round((item.price * story * p.market.uf(day)) / p.market.uf(p.base) / 10) * 10;
}

/** A receipt's items adding up to `amount` (after their own discounts), positions in printed order. */
function receiptItems(chain: Chain, day: Ymd, amount: number, rs: Rng, prices: Prices): StoreReceiptItem[] {
  const units = CATALOG.filter((c) => !c.weighed);
  const weighed = CATALOG.filter((c) => c.weighed);
  const minWeighed = Math.min(...weighed.map((c) => priceAt(c, day, prices))) * MIN_KG;
  if (amount < WEIGHED_RESERVE.min) throw new Error(`demo: a ${chain} charge of ${amount} is too small for a receipt`);
  const items: Omit<StoreReceiptItem, "position">[] = [];
  let net = 0;
  const target = amount - rs.int(WEIGHED_RESERVE.min, WEIGHED_RESERVE.max);
  for (let misses = 0; misses < 4 && items.length < 30; ) {
    const c = rs.pick(units);
    const price = priceAt(c, day, prices);
    const qty = rs.chance(0.2) ? 2 : 1;
    const total = price * qty;
    const discount = rs.chance(0.08) ? Math.round((total * 0.2) / 10) * 10 : 0;
    if (net + total - discount > target) {
      misses++;
      continue;
    }
    const shrunk = shrunkOn(c, day, prices);
    items.push({
      barcode: requireBarcode(shrunk ? SHRUNK_BARCODES : BARCODES, c),
      description: shrunk && c.shrink ? c.shrink[chain] : c[chain],
      qty: String(qty),
      qty_unit: "un",
      unit_price: price,
      total,
      discount,
      discount_labels: discount > 0 ? [CHAIN_PROMO[chain]] : [],
    });
    net += total - discount;
  }
  // The weighed item takes the rest, at a per-kilo price that puts its kilos in range.
  const rest = amount - net;
  if (rest < minWeighed) throw new Error(`demo: ${rest} pesos left for a weighed item on a ${chain} receipt`);
  const fits = weighed.filter((c) => {
    const kg = rest / priceAt(c, day, prices);
    return kg >= MIN_KG && kg <= MAX_KG;
  });
  if (fits.length === 0) throw new Error(`demo: no weighed item fits ${rest} pesos on a ${chain} receipt`);
  const w = rs.pick(fits);
  const kg = Math.round((rest / priceAt(w, day, prices)) * 1000) / 1000;
  const fruit: Omit<StoreReceiptItem, "position"> = {
    barcode: null,
    description: w[chain],
    qty: kg.toFixed(3),
    qty_unit: "kg",
    unit_price: Math.round(rest / kg),
    total: rest,
    discount: 0,
    discount_labels: [],
  };
  items.splice(rs.int(0, items.length), 0, fruit);
  return items.map((it, position) => ({ position, ...it }));
}

/** Imports the window's receipts, then classifies the catalog. Returns how many receipts were written. */
export function writeGroceryReceipts(ledger: Ledger, market: MarketReader): number {
  const window = ledger.person.groceryReceipts;
  if (!window) return 0;
  const seed = ledger.person.seed;
  const charges = ledger.statements
    .filter((s) => s.currency === "clp") // convention-ok: Chilean supermarket charges are pesos
    .flatMap((s) => s.lines)
    .filter((l) => monthOf(l.date) >= window.from && monthOf(l.date) <= window.to)
    .flatMap((l) => {
      const chain = (Object.keys(CHAIN_MERCHANT) as Chain[]).find((c) => CHAIN_MERCHANT[c] === l.merchant);
      return chain ? [{ chain, day: l.date, amount: l.amount }] : [];
    })
    .sort((a, b) => a.day.localeCompare(b.day) || a.chain.localeCompare(b.chain) || a.amount - b.amount);

  const prices: Prices = { base: `${window.from}-01`, market };
  const seen = new Set<string>();
  let boleta = 41_250_000;
  for (const [n, c] of charges.entries()) {
    const rs = stream(seed, `grocery|${c.chain}|${c.day}|${n}`);
    boleta += rs.int(40, 160);
    const number = c.chain === "lider" ? String(boleta) : `${rs.int(1_000_000, 9_999_999)}`;
    const time = `${String(rs.int(9, 21)).padStart(2, "0")}:${String(rs.int(0, 59)).padStart(2, "0")}:${String(rs.int(0, 59)).padStart(2, "0")}`;
    const documentKey =
      c.chain === "lider"
        ? `<boleta-${number}@info.lider.demo>`
        : Array.from({ length: 64 }, () => "0123456789abcdef"[rs.int(0, 15)]).join("");
    const payload = storeReceiptKind.payload.parse({
      document: { kind: c.chain === "lider" ? "email" : "photo", key: documentKey, photo_taken_on: c.chain === "lider" ? null : c.day },
      receipt: {
        chain: c.chain,
        number,
        branch: CHAIN_STORE[c.chain].branch,
        city: CHAIN_STORE[c.chain].city,
        purchased_at: `${c.day} ${time}`,
        purchase_date_source: "printed",
        items: receiptItems(c.chain, c.day, c.amount, rs, prices),
        receipt_discounts: [],
        payments: [{ method: CHAIN_PAYMENT[c.chain], amount: c.amount }],
        loyalty_points: c.chain === "lider" ? Math.floor(c.amount / 100) : null,
      },
    });
    const res = applyStoreReceipt(payload);
    if (res.receipt_status !== "inserted") throw new Error(`demo: ${c.chain} receipt ${number} of ${c.day}: ${res.receipt_status}`);
    // Jumbo's receipt is linked to the card line that charged it (two charges of one day and
    // amount stay ambiguous, as the app leaves them); Lider's was paid with a bank card, not
    // the Lider card, so it writes no line.
    const expected = c.chain === "jumbo" ? ["matched", "ambiguous_card_line"] : ["not_card_paid"];
    if (!expected.includes(res.movement.status)) throw new Error(`demo: ${c.chain} receipt ${number} of ${c.day}: card line ${res.movement.status}`);
    seen.add(`${c.chain}|${res.receipt_key}`);
  }

  // The catalog: one product per item across both chains, the unclassified rows left for the workbench.
  // A shrunk package printed in the window is merged into its product, and the product's packages
  // get their contents, so the page prices it per gram and names the smaller package.
  const windowMonths = monthsBetween(window.from, window.to);
  for (const c of CATALOG) {
    if (c.unclassified) continue;
    let productId: number | null = null;
    for (const chain of Object.keys(CHAIN_MERCHANT) as Chain[]) {
      const targets = [{ barcode: BARCODES.get(c) ?? null, description: c[chain] }];
      if (c.shrink && c.shrink.fromMonth <= windowMonths) {
        targets.push({ barcode: requireBarcode(SHRUNK_BARCODES, c), description: c.shrink[chain] });
      }
      const r = classifyGroceryGroups({
        store_chain: chain,
        targets,
        ...(productId == null ? { new_product_name: c.product } : { product_id: productId }),
      });
      productId = r.product_id;
    }
    if (productId == null) throw new Error(`demo: ${c.product} was not classified`);
    if (c.weighed) updateGroceryProductBaseUnit(productId, "kg");
    if (c.contentG != null) {
      updateGroceryProductBaseUnit(productId, "g");
      for (const alias of groceryProductDetail(productId).aliases) {
        const shrunk = c.shrink != null && alias.barcode === SHRUNK_BARCODES.get(c);
        const grams = shrunk && c.shrink ? c.shrink.contentG : c.contentG;
        updateGroceryAliasConfig(alias.id, { content_value: grams, content_unit: "g" });
      }
    }
  }
  return seen.size;
}
