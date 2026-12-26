/**
 * What an expense row shows as names (2026-10-31): the merchant as a person reads it, and the
 * short label of what the line is linked to. Display only — the line's `merchant` (which merchant
 * rules, the receipt matcher and the real-estate matcher read) stays the bank's text, and the
 * full link detail stays on `payment_receipt` / `transfer_counterparty` for the ⓘ card.
 *
 * Merchant (`display_merchant`, set when it differs from `merchant`):
 *   - a checking transfer whose mail names its counterparty: «Transf. a <label>» / «Transf. de <label>»
 *     (the bank's own wording is cut — «Transf a INMOBILIARIA Y CONSTR» — or names nobody)
 *   - else the bank's clutter dropped (BCI's « (T)», the PDF's glued «COMPRAS P.A.T.» column,
 *     «, SANTIAGO», an account number or the old «Agustinas » branch at the start), the payment
 *     processor's prefix taken off («MERPAGO*», «PAYU *», «HAULMER*»… → `merchant_processor`),
 *     then the vendor catalog (`vendorCatalog.ts`); a card merchant the listing cut reads as the
 *     longer merchant it starts on the same account, when they all read the same
 *   - a name the catalog does not know, with a shop's or processor's own receipt: the receipt's payee
 *   - a card name the catalog does not know, on the charge of a grocery receipt: the catalog's name
 *     for the receipt's branch («SUPERMERCADO PLAZA OLMO LTDA.» → «Lider Express (Olmo)»)
 *   - a payslip line: its label spelled, its employer without the legal suffix
 *
 * Link label (`link_label`):
 *   - a receipt: the payee, never the processor («Fogata Burger (Aurora)», not «… (Uber Eats)»);
 *     the catalog first; « - X» and a known brand followed by a branch read «Brand (X)»; legal
 *     suffixes off; MercadoLibre sellers title-cased, the first one + «+N»; a URL its host; an
 *     e-mail or a processor placeholder nothing; a stay its city (+ nights); a ticket its event
 *     (+ its day), or what was bought when it names no event (a parking add-on)
 *   - an App Store app: the name before its tagline («Kavora - Music Rooms & Chat» → «Kavora»)
 *   - a transfer: the catalog by RUT, else the name the RUT is known by (one written in lower or
 *     mixed case — a contact the user named — over the bank's capitals, then the most frequent),
 *     the catalog by name, then a company without its legal suffix or a person's first name +
 *     first surname, title-cased
 *   - `inline`: false when the shown merchant already contains the label (no repeating it on the row)
 */
import { addDaysIso, normalizeRut, rutVerifierHolds, WEB_PASTE_MERCHANT_TRUNCATION_WIDTH, daysBetweenIso } from "nw-tracker-contracts";
import { db } from "./db.js";
import type { CategoryRuleLinkDto, ExpenseLineRecurring, ExpenseLinkLabel, FlowCcExpenseLineRow } from "./expenseLineTypes.js";

export type { CategoryRuleLinkDto, ExpenseLinkLabel };
import type { TransferCounterpartyDto } from "./bankTransferNotices.js";
import type { PaymentReceiptDto } from "./paymentProcessorReceipts.js";
import { MERCADOPAGO_PREFIX_CHARGE, STORE_STATEMENT_NAME_FOR_PREFIX_CHARGE } from "./receiptStatementNames.js";
import {
  hostOfUrl,
  isEmailAddress,
  isPlaceholderPayee,
  looksLikeCompany,
  shortPersonName,
  stripLegalSuffix,
  titleCaseName,
  trimNameEdges,
} from "./expenseNameText.js";
import { repairMojibake } from "./textRepair.js";
import { cleanBankMerchant, splitProcessorPrefix } from "./bankMerchantName.js";
import { shownNameFields, type ShownNameFields } from "./expenseShownName.js";
import { linkKeyForName } from "./expenseCategoryRules.js";

export { cleanBankMerchant, splitProcessorPrefix };
import { foldVendorName, loadVendorCatalog, type VendorCatalog, type VendorNamePrint } from "./vendorCatalog.js";
import { groceryBranchMerchantByCardLine, type ReceiptChargeLine } from "./groceryReceiptCardCharges.js";


export type ExpenseDisplayNames = {
  display_merchant?: string;
  merchant_processor?: string;
  link_label?: ExpenseLinkLabel;
  /** A cut branch that could be several places: the user picks one (`key`: the folded name). */
  branch_choices?: { key: string; options: string[] };
  /** What a specific category rule for this line is keyed on (`expenseCategoryRules.ts`). */
  category_link?: CategoryRuleLinkDto;
};


const FOOD_DELIVERY_RECEIPTS = new Set(["uber_eats", "uber_eats_summary", "rappi"]);

/**
 * Receipts of the shop itself or of a payment processor: their payee is the merchant the bank's
 * name hides («COMERCIALPRUEBA» → «Huertos del Sol»). Platforms selling for others (Uber Eats,
 * MercadoLibre, the App Store, stays) keep the platform as the merchant and the payee as the link.
 */
const RECEIPT_NAMES_MERCHANT = new Set([
  "shopify",
  "flow",
  "pago_facil",
  "calvin_klein",
  "adidas",
  "dynavap",
  "club_domino",
  "micoca_cola",
]);

/** «Kavora - Music Rooms & Chat», «Lumora Music App: Meet & Play + Kavora - …» → «Kavora», «Lumora + Kavora». */
export function appStoreLabel(name: string, catalog: VendorCatalog): string {
  const apps = name
    .split(/\s\+\s/)
    .map((app) => {
      const short = stripLegalSuffix(app.split(/ - | – |: |, | \(/)[0]!.trim());
      return catalog.lookup(app) ?? catalog.lookup(short) ?? short;
    })
    .filter(Boolean);
  return [...new Set(apps)].join(" + ");
}

/** Brands receipts print with a branch («Fogata Burger - Aurora», «El Fogon Bar (Olmo)»). */
export function brandsFromPayees(payees: Iterable<string>): string[] {
  const brands = new Set<string>();
  for (const p of payees) {
    const m = /^(.+?)\s+-\s+\S/.exec(p) ?? /^(.+?)\s*\([^)]+\)\s*$/.exec(p);
    const brand = m ? trimNameEdges(m[1]!) : "";
    if (brand.length >= 4) brands.add(brand);
  }
  return [...brands].sort((a, b) => b.length - a.length);
}

const LODGING_PROCESSORS = new Set(["booking", "airbnb", "stripe", "accor"]);

/** Ticket vendors: the merchant stays the vendor, the link is the event. */
const TICKET_PROCESSORS = new Set(["puntoticket", "toliv", "ticketmaster_cl", "ticketmaster_nz", "paylogic", "aitickets", "ticketplus"]);

function nightsBetween(checkIn: string, checkOut: string): number | null {
  const nights = daysBetweenIso(checkIn, checkOut);
  return nights > 0 ? nights : null;
}

/** The short label of a receipt's payee; null when it names nobody. */
export function receiptLabel(
  r: Pick<PaymentReceiptDto, "processor" | "payee" | "stay"> & Partial<Pick<PaymentReceiptDto, "event" | "concept" | "vehicle_permit">>,
  catalog: VendorCatalog,
  brands: readonly string[]
): { text: string; nights: number | null; event_on?: string } | null {
  if (LODGING_PROCESSORS.has(r.processor) && r.stay?.city) {
    return { text: r.stay.city, nights: nightsBetween(r.stay.check_in, r.stay.check_out) };
  }
  if (r.event) return { text: r.event.name, nights: null, event_on: r.event.starts_on };
  // A municipality's vehicle permit: what was paid («Permiso de circulación 2026 · 1ª cuota»).
  if (r.vehicle_permit && r.concept) return { text: r.concept, nights: null };
  // A ticket vendor's receipt for something that is no event (parking bought apart): what it was.
  if (TICKET_PROCESSORS.has(r.processor) && r.concept) return { text: r.concept, nights: null };
  if (r.processor === "apple_app_store") return { text: appStoreLabel(r.payee, catalog), nights: null };
  // A registrar's order: what it bought («crfrsr.io»); the registrar is the merchant.
  if (r.processor === "namecheap" && r.concept) return { text: r.concept, nights: null };
  const payee = repairMojibake(r.payee).trim();
  if (!payee || isEmailAddress(payee) || isPlaceholderPayee(payee)) return null;
  const host = hostOfUrl(payee);
  if (host) return { text: catalog.lookup(host) ?? host, nights: null };
  const direct = catalog.lookup(payee);
  if (direct) return { text: direct, nights: null };
  if (r.processor === "mercadolibre") {
    const sellers = payee.split(/,\s*/).filter(Boolean);
    const first = sellers[0]!;
    const label = catalog.lookup(first) ?? titleCaseName(stripLegalSuffix(first));
    return { text: sellers.length > 1 ? `${label} +${sellers.length - 1}` : label, nights: null };
  }
  let text = trimNameEdges(payee).replace(/^(.+?)\s+-\s+(.+)$/, "$1 ($2)");
  if (!text.includes("(")) {
    const folded = foldVendorName(text);
    const brand = brands.find((b) => folded.startsWith(`${foldVendorName(b)} `));
    if (brand) text = `${brand} (${text.slice(brand.length).trim()})`;
  }
  text = stripLegalSuffix(text);
  if (text === text.toUpperCase()) text = titleCaseName(text);
  return { text: catalog.lookup(text) ?? text, nights: null };
}

/** `RUT` → the name it is known by; `name:<folded>` for counterparties no mail gave a RUT. */
export type CounterpartyNames = Map<string, string>;

/**
 * The name each counterparty is known by, over every stored notice: a name written in lower or
 * mixed case (a contact the user saved) over the bank's capitals, then the most frequent, then the
 * latest.
 */
export function loadCounterpartyNames(): CounterpartyNames {
  const rows = db
    .prepare(
      `SELECT CASE WHEN kind = 'incoming' THEN from_rut ELSE to_rut END AS rut,
              CASE WHEN kind = 'incoming' THEN from_name ELSE to_name END AS name,
              COUNT(*) AS n, MAX(notice_date) AS last
       FROM bank_transfer_notices
       WHERE kind <> 'between_own_products'
       GROUP BY 1, 2`
    )
    .all() as { rut: string | null; name: string | null; n: number; last: string }[];
  return counterpartyNamesFromRows(rows);
}

export function counterpartyNamesFromRows(
  rows: readonly { rut: string | null; name: string | null; n: number; last: string }[]
): CounterpartyNames {
  const best = new Map<string, { name: string; score: [number, number, string] }>();
  for (const r of rows) {
    const name = repairMojibake(r.name ?? "").trim();
    if (!name || !r.rut) continue;
    const key = normalizeRut(r.rut);
    const letters = name.replace(/[^\p{L}]/gu, "");
    const ownSpelling = letters !== letters.toUpperCase() ? 1 : 0;
    const score: [number, number, string] = [ownSpelling, r.n, r.last];
    const cur = best.get(key);
    const better =
      !cur ||
      score[0] > cur.score[0] ||
      (score[0] === cur.score[0] && (score[1] > cur.score[1] || (score[1] === cur.score[1] && score[2] > cur.score[2])));
    if (better) best.set(key, { name, score });
  }
  return new Map([...best].map(([k, v]) => [k, v.name]));
}

/** The short label of a transfer counterparty; null when the mail names nobody. */
export function counterpartyLabel(
  c: Pick<TransferCounterpartyDto, "name" | "rut">,
  catalog: VendorCatalog,
  names: CounterpartyNames
): string | null {
  const byRut = catalog.lookupRut(c.rut);
  if (byRut) return byRut;
  const known = (c.rut ? names.get(normalizeRut(c.rut)) : null) ?? repairMojibake(c.name ?? "").trim();
  if (!known) return null;
  const listed = catalog.lookup(known) ?? (c.name ? catalog.lookup(c.name) : null);
  if (listed) return listed;
  if (looksLikeCompany(known)) return titleCaseName(stripLegalSuffix(known));
  return shortPersonName(titleCaseName(known));
}

/** A checking movement's name from its party: «Devolución X» for a refund, else the transfer's wording. */
function partyLineName(party: TransferParty): string {
  return party.refund ? `Devolución ${party.label}` : transferLineName(party.direction, party.label);
}

/** A checking transfer's name, from its counterparty's label: the one wording for a mail and a cartola line. */
function transferLineName(direction: "in" | "out", label: string): string {
  return direction === "out" ? `Transf. a ${label}` : `Transf. de ${label}`;
}

/**
 * The counterparty a cartola's own transfer line prints, for a line no transfer mail names:
 * «Transf a X» / «Transf. a X» / «TRANSF A X» going out, «Transf de X» / «Transf. X» / «TRANSF. X»
 * coming in. The number the cartola prints before it is the counterparty's RUT when its verifier
 * holds («0123456785 TRANSF. …» → 12.345.678-5). Its label is then the mail's rule
 * (`counterpartyLabel`): the catalog's name for the RUT, the name the RUT's mails go by, else the
 * printed name. Words with digits (a document number glued in) are dropped. Null for anything
 * else: a generic «Transf. Internet a otro Bancos», or a name too cut to read (fewer than three
 * letters).
 */
export function cartolaTransferParty(raw: string): { direction: "in" | "out"; name: string; rut: string | null } | null {
  const m = /^(?:(\S*\d\S*)\s+)?transf(?:\.\s*|\s+)(?:(a|de)\s+)?(.+)$/i.exec(
    raw.trim().replace(/^Agustinas\s+/i, "")
  );
  if (!m) return null;
  const name = m[3]!
    .split(/\s+/)
    .filter((w) => !/\d/.test(w))
    .join(" ")
    .trim();
  if (/^internet\b/i.test(name) || name.replace(/[^\p{L}]/gu, "").length < 3) return null;
  return { direction: m[2]?.toLowerCase() === "a" ? "out" : "in", name, rut: cartolaPrintedRut(raw) };
}

/**
 * A cartola's «Traspaso a X» / «Traspaso de X»: X is no person (an account kind, a product), so it is
 * the transfer's party as printed («Cuenta de Otro Banco»). Null for any other line.
 */
export function cartolaTraspasoParty(cleaned: string): TransferParty | null {
  const m = /^traspaso\s+(a|de)\s+(.+)$/i.exec(cleaned.trim());
  return m ? { direction: m[1]!.toLowerCase() === "a" ? "out" : "in", label: m[2]!.trim() } : null;
}

/** Who a checking movement's money went to or came from, and its short label. */
export type TransferParty = {
  direction: "in" | "out";
  label: string;
  /** A refund the party paid back («DEVOLUCION X»), not a transfer. */
  refund?: true;
};

/**
 * The party of a checking movement, the one rule every list names transfers by: the counterparty a
 * transfer mail names (labelled with the RUT the cartola prints when the mail has none), else, for a
 * line the vendor catalog does not know, the counterparty the cartola's own transfer line prints
 * («TRANSF. X», «Transf a X»), else what a «Traspaso a X» names. Null for anything else (a cash
 * withdrawal, a fee, a known merchant) and for a transfer between the client's own products.
 * Display only: rules keep matching the bank's text.
 */
export function checkingTransferParty(
  line: Pick<FlowCcExpenseLineRow, "merchant" | "transfer_counterparty">,
  ctx: DisplayNameContext
): TransferParty | null {
  const raw = line.merchant ?? "";
  const cp = line.transfer_counterparty;
  if (cp) {
    if (cp.direction === "own") return null;
    const printedRut = !cp.rut ? cartolaPrintedRut(raw) : null;
    const label = counterpartyLabel(printedRut ? { ...cp, rut: printedRut } : cp, ctx.catalog, ctx.counterparties);
    return label ? { direction: cp.direction, label } : null;
  }
  if (!raw) return null;
  const { name, listed } = catalogMerchant(raw, ctx.catalog);
  if (listed != null) return null;
  const printed = cartolaTransferParty(raw);
  const label = printed ? counterpartyLabel(printed, ctx.catalog, ctx.counterparties) : null;
  if (printed && label) return { direction: printed.direction, label };
  const refund = cartolaRefundParty(raw);
  const refundLabel = refund ? counterpartyLabel(refund, ctx.catalog, ctx.counterparties) : null;
  if (refund && refundLabel) return { direction: "in", label: refundLabel, refund: true };
  return cartolaTraspasoParty(name);
}

/**
 * Who paid back a cartola's «DEVOLUCION X» credit (a refund, not a transfer): X as printed, often cut
 * («CLINICA EJE»), with the RUT the cartola prints before it. Null for any other line.
 */
export function cartolaRefundParty(raw: string): { name: string; rut: string | null } | null {
  const m = /^(?:Agustinas\s+)?(?:\S*\d\S*\s+)?devoluci[oó]n\s+(.+)$/i.exec(raw.trim());
  if (!m) return null;
  const name = m[1]!.trim();
  return name.replace(/[^\p{L}]/gu, "").length < 3 ? null : { name, rut: cartolaPrintedRut(raw) };
}

/** The counterparty's RUT a cartola line prints before «Transf» / «Devolución», when its verifier holds; else null. */
export function cartolaPrintedRut(raw: string): string | null {
  const m = /^(?:Agustinas\s+)?(\S*\d\S*)\s+(?:transf|devoluci[oó]n)\b/i.exec(raw.trim());
  return m && rutVerifierHolds(m[1]) ? normalizeRut(m[1]) : null;
}

function contains(haystack: string, needle: string): boolean {
  const h = foldVendorName(haystack);
  const n = foldVendorName(needle);
  return n.length > 0 && h.includes(n);
}

export type DisplayNameContext = {
  catalog: VendorCatalog;
  counterparties: CounterpartyNames;
  brands: readonly string[];
  /** Each card account's merchants as printed (folded, distinct): evidence for a cut name. */
  cardMerchantsByAccount: ReadonlyMap<number, readonly string[]>;
  /** The events a ticket receipt names, by the day they start (`inEventCharge`). */
  ticketEventsByDay?: ReadonlyMap<string, readonly TicketEvent[]>;
  /**
   * Card line (`statement_line_id`) → the bank merchant of the branch its grocery receipt names
   * (`groceryReceiptCardCharges.ts`).
   */
  groceryBranchMerchantByLine?: ReadonlyMap<number, string>;
};

export type TicketEvent = { name: string; starts_on: string };

/**
 * Vendors that sell inside an event (the producer's bars and lockers, a ticket vendor's in-event
 * charges): a charge of one, with no receipt of its own, on the day an event the user holds a ticket
 * for starts or the day after (nights run past midnight) links as a guess to that event — «Glovox
 * · ≈ DGTL». By the catalog's brand.
 */
const IN_EVENT_VENDORS = new Set(["Glovox", "Toliv"]);

/** The ticket events by start day (every ticket receipt that names one). */
export function loadTicketEventsByDay(): Map<string, TicketEvent[]> {
  const rows = db
    .prepare(
      `SELECT DISTINCT event_name AS name, event_starts_on AS starts_on FROM payment_processor_receipts
       WHERE event_name IS NOT NULL AND event_starts_on IS NOT NULL`
    )
    .all() as TicketEvent[];
  const out = new Map<string, TicketEvent[]>();
  for (const e of rows) out.set(e.starts_on, [...(out.get(e.starts_on) ?? []), e]);
  return out;
}

/** The one event an in-event charge on `day` belongs to, or null (none, or several). */
export function inEventCharge(day: string | null | undefined, byDay: ReadonlyMap<string, readonly TicketEvent[]>): TicketEvent | null {
  if (!day || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const prev = addDaysIso(day, -1);
  const found = [...(byDay.get(day) ?? []), ...(byDay.get(prev) ?? [])];
  const names = new Set(found.map((e) => e.name));
  return names.size === 1 ? found[0]! : null;
}

/**
 * The folded merchants each card account's lines print. A refund line paired with its purchase by
 * structured state (`refund_of_line_id`: a prepayment's credit, an annulment, a paired nota) is the
 * same purchase under another printed name, so its merchant is no evidence of another one.
 */
export function cardMerchantsByAccount(
  lines: readonly (Pick<FlowCcExpenseLineRow, "source" | "merchant" | "account_id"> & { refund_of_line_id?: number })[]
): Map<number, string[]> {
  const sets = new Map<number, Set<string>>();
  for (const l of lines) {
    if (l.source !== "cc" || !l.merchant || l.refund_of_line_id != null) continue;
    const folded = foldVendorName(l.merchant);
    if (!folded) continue;
    let set = sets.get(l.account_id);
    if (!set) sets.set(l.account_id, (set = new Set()));
    set.add(folded);
  }
  return new Map([...sets].map(([k, v]) => [k, [...v]]));
}

export function loadDisplayNameContext(
  lines: readonly (Pick<FlowCcExpenseLineRow, "payment_receipt" | "source" | "merchant" | "account_id"> &
    ReceiptChargeLine & { refund_of_line_id?: number })[]
): DisplayNameContext {
  const payees = lines.flatMap((l) =>
    l.payment_receipt && l.payment_receipt.processor !== "apple_app_store" ? [l.payment_receipt.payee] : []
  );
  return {
    catalog: loadVendorCatalog(),
    counterparties: loadCounterpartyNames(),
    brands: brandsFromPayees(payees),
    cardMerchantsByAccount: cardMerchantsByAccount(lines),
    ticketEventsByDay: loadTicketEventsByDay(),
    groceryBranchMerchantByLine: groceryBranchMerchantByCardLine(lines),
  };
}

type CatalogMerchant = {
  name: string;
  processor: string | null;
  listed: string | null;
  brand: string | null;
  choices: ExpenseDisplayNames["branch_choices"] | null;
};

/**
 * Each loaded catalog's answers by printed form and merchant text: a catalog is read once per build
 * and never changed, and the lines print the same merchants over and over. Frozen: lines share them.
 */
const catalogMerchantAnswers = new WeakMap<VendorCatalog, Map<string, Readonly<CatalogMerchant>>>();

/** A bank merchant through the catalog: cleaned, processor prefix off, then looked up. */
function catalogMerchant(raw: string, catalog: VendorCatalog, printed: VendorNamePrint = "statement"): Readonly<CatalogMerchant> {
  let answers = catalogMerchantAnswers.get(catalog);
  if (!answers) catalogMerchantAnswers.set(catalog, (answers = new Map()));
  const key = `${printed}\u0000${raw}`;
  const known = answers.get(key);
  if (known) return known;
  const found = Object.freeze(lookUpCatalogMerchant(raw, catalog, printed));
  if (found.choices) Object.freeze(found.choices);
  answers.set(key, found);
  return found;
}

function lookUpCatalogMerchant(raw: string, catalog: VendorCatalog, printed: VendorNamePrint): CatalogMerchant {
  const cleaned = cleanBankMerchant(raw);
  const { name, processor } = splitProcessorPrefix(cleaned);
  for (const key of [name, cleaned]) {
    const m = catalog.match(key, printed);
    if (m) {
      const choices = m.branchChoices ? { key: foldVendorName(key), options: m.branchChoices } : null;
      return { name, processor, listed: m.display, brand: m.brand, choices };
    }
  }
  return { name, processor, listed: null, brand: null, choices: null };
}

const PAYSLIP_LABEL_WORDS: readonly [RegExp, string][] = [
  [/\bUnico\b/g, "Único"],
  [/\bCotizacion\b/g, "Cotización"],
  [/\bComision\b/g, "Comisión"],
];

/** «Impuesto Unico (LQ) · EMPRESA CHILE SPA» → «Impuesto Único · Empresa Chile». */
export function payslipLineName(raw: string): string {
  const parts = raw.split(" · ");
  const employer = parts.length > 1 ? parts.pop()! : null;
  let label = parts.join(" · ").replace(/\s*\(LQ\)\s*$/i, "").trim();
  if (label === label.toUpperCase()) label = titleCaseName(label);
  for (const [re, word] of PAYSLIP_LABEL_WORDS) label = label.replace(re, word);
  return employer ? `${label} · ${titleCaseName(stripLegalSuffix(employer))}` : label;
}

/**
 * The name a pending listing of an automatic declared payment posts under: the vendor catalog's name
 * for the entry's first pattern the line's own merchant does not carry («SEG AUTO SANTANDER» for the
 * car insurance listed as «CONVENIO P.A.T.»). Null when the entry has no such pattern, or none the
 * catalog knows — the caller then falls back to the entry's own name.
 */
function recurringPostedListed(
  merchant: string,
  patterns: readonly string[],
  ctx: DisplayNameContext
): { listed: string | null; hasOther: boolean } {
  const others = patterns.filter((p) => !contains(merchant, p));
  for (const p of others) {
    const listed = catalogMerchant(p, ctx.catalog).listed;
    if (listed) return { listed, hasOther: true };
  }
  return { listed: null, hasOther: others.length > 0 };
}

/**
 * A card merchant the bank's listing cut («PAYU *UBER EA»: the web table and the feed's pending
 * rows cut at 15 characters, and the bank collapses spaces before sending it, so the stored length
 * says nothing) shows as the longer merchant it starts — when the same account's lines print one —
 * if every such merchant reads the same through the catalog. Null when none does, or they differ;
 * else that name with its catalog brand.
 */
function cutMerchantListed(raw: string, accountId: number, ctx: DisplayNameContext): { listed: string; brand: string | null } | null {
  let answers = cutMerchantAnswers.get(ctx);
  if (!answers) cutMerchantAnswers.set(ctx, (answers = new Map()));
  const key = `${accountId}\u0000${raw}`;
  if (answers.has(key)) return answers.get(key)!;
  const found = lookUpCutMerchantListed(raw, accountId, ctx);
  answers.set(key, found && Object.freeze(found));
  return found;
}

/** {@link cutMerchantListed}'s answers per build context, by account and merchant text. */
const cutMerchantAnswers = new WeakMap<DisplayNameContext, Map<string, Readonly<{ listed: string; brand: string | null }> | null>>();

function lookUpCutMerchantListed(raw: string, accountId: number, ctx: DisplayNameContext): { listed: string; brand: string | null } | null {
  const folded = foldVendorName(raw);
  if (!folded || folded.length > WEB_PASTE_MERCHANT_TRUNCATION_WIDTH) return null;
  const longer = (ctx.cardMerchantsByAccount.get(accountId) ?? []).filter(
    (m) => m.length > folded.length && m.startsWith(folded)
  );
  if (longer.length === 0) return null;
  const reads = longer.map((m) => catalogMerchant(m, ctx.catalog));
  const listed = new Set(reads.map((r) => r.listed));
  if (listed.size !== 1) return null;
  const [first] = reads;
  return first?.listed == null ? null : { listed: first.listed, brand: first.brand };
}

/** The names one line shows. */
export function expenseLineDisplayNames(
  line: Pick<FlowCcExpenseLineRow, "source" | "merchant" | "account_id" | "payment_receipt" | "transfer_counterparty"> &
    Partial<Pick<FlowCcExpenseLineRow, "recurring_payment" | "purchase_on" | "occurred_on" | "statement_line_id" | "web_paste">>,
  ctx: DisplayNameContext
): ExpenseDisplayNames {
  const out: ExpenseDisplayNames = {};
  const raw = line.merchant ?? "";
  const cp = line.transfer_counterparty;
  // A mail that names no RUT is labelled by the RUT the cartola line prints, when it prints one.
  const printedRut = line.source === "checking" && cp && !cp.rut ? cartolaPrintedRut(raw) : null;
  const cpLabel = cp ? counterpartyLabel(printedRut ? { ...cp, rut: printedRut } : cp, ctx.catalog, ctx.counterparties) : null;

  let shown = raw;
  // The catalog's name for the line's own merchant (null when it does not know it).
  let ownListed: string | null = null;
  let ownBrand: string | null = null;
  const party = line.source === "checking" ? checkingTransferParty(line, ctx) : null;
  if (line.source === "checking" && cp && party) {
    shown = partyLineName(party);
  } else if (line.source === "payslip" && raw) {
    shown = payslipLineName(raw);
  } else if (raw) {
    // A listing's line (web table, the feed's pending rows) may be cut at 15 characters.
    const listing = line.source === "cc" && line.web_paste === true;
    const own = catalogMerchant(raw, ctx.catalog, listing ? "listing" : "statement");
    const { name, processor, brand } = own;
    let { listed, choices } = own;
    // A listing's branch («Salcobrand (Los)») reads as the longer name of that brand the card
    // prints («SALCOBRAND LOS PRESIDENTES»), when every such name reads the same.
    if (listing && listed != null && brand != null && listed !== brand) {
      const longer = cutMerchantListed(raw, line.account_id, ctx);
      if (longer != null && longer.brand === brand) {
        listed = longer.listed;
        choices = null;
      }
    }
    ownBrand = brand;
    let known = listed ?? (line.source === "cc" ? (cutMerchantListed(raw, line.account_id, ctx)?.listed ?? null) : null);
    // A marketplace receipt proves the store behind a bare processor-prefix charge («MP *MERCADOPAGO NT»).
    const proof = line.payment_receipt;
    if (known == null && proof && !proof.guess && MERCADOPAGO_PREFIX_CHARGE[proof.processor]?.test(raw.trim())) {
      const store = STORE_STATEMENT_NAME_FOR_PREFIX_CHARGE[proof.processor];
      known = store ? catalogMerchant(store, ctx.catalog).listed : null;
    }
    ownListed = known;
    // A cartola transfer no mail names: its printed counterparty, through the mail's label rule.
    shown = known ?? (party ? partyLineName(party) : name);
    if (processor) out.merchant_processor = processor;
    if (choices) out.branch_choices = choices;
    // A shop's or processor's receipt names the merchant the bank's name hides.
    const r = line.payment_receipt;
    // So does a grocery receipt on its card charge: the catalog's name for the receipt's branch.
    const branchMerchant =
      line.source === "cc" && line.statement_line_id != null ? ctx.groceryBranchMerchantByLine?.get(line.statement_line_id) : undefined;
    const branchListed = known == null && branchMerchant ? catalogMerchant(branchMerchant, ctx.catalog).listed : null;
    if (branchListed) {
      shown = branchListed;
    } else if (known == null && r && !r.guess && RECEIPT_NAMES_MERCHANT.has(r.processor)) {
      const label = receiptLabel(r, ctx.catalog, ctx.brands);
      if (label) shown = label.text;
    }
  }
  if (shown && shown !== raw) out.display_merchant = shown;

  const r = line.payment_receipt;
  if (r) {
    const label = receiptLabel(r, ctx.catalog, ctx.brands);
    if (label) {
      out.link_label = {
        arrow: r.guess ? "≈" : "→",
        text: label.text,
        nights: label.nights,
        ...(label.event_on ? { event_on: label.event_on } : {}),
        inline: !contains(shown, label.text),
      };
      // A stay's label is its city, a ticket's its event: no rule per city or per event.
      if (label.nights == null && !LODGING_PROCESSORS.has(r.processor) && !TICKET_PROCESSORS.has(r.processor) && !r.vehicle_permit) {
        const app = r.processor === "apple_app_store";
        const key = linkKeyForName(label.text);
        if (key) {
          out.category_link = {
            kind: app ? "app" : "receipt",
            key,
            label: label.text,
            specific_default: app || !FOOD_DELIVERY_RECEIPTS.has(r.processor),
          };
        }
      }
    }
  } else if (cp && cpLabel) {
    const arrow = cp.direction === "out" ? "→" : cp.direction === "in" ? "←" : "⇄";
    out.link_label = { arrow, text: cpLabel, nights: null, inline: !contains(shown, cpLabel) };
    if (cp.direction !== "own") {
      const key = cp.rut ? normalizeRut(cp.rut) : `N:${foldVendorName(cp.name ?? cpLabel)}`;
      out.category_link = { kind: "recipient", key, label: cpLabel, specific_default: true };
    }
  } else if (line.source === "cc" && ownBrand && IN_EVENT_VENDORS.has(ownBrand) && ctx.ticketEventsByDay) {
    const event = inEventCharge(line.purchase_on ?? line.occurred_on, ctx.ticketEventsByDay);
    if (event) out.link_label = { arrow: "≈", text: event.name, nights: null, event_on: event.starts_on, inline: true };
  } else if (line.recurring_payment) {
    // A charge only a declared payment's day and amount identify (a pending listing under another name).
    // The line shows the name the bank posts it under (the entry's other pattern; the entry's own name
    // when the catalog knows none), with no link. A line whose own name the catalog knows, or that
    // carries only the entry's patterns itself, keeps the «≈» link with the entry's name.
    const { name, patterns } = line.recurring_payment;
    const posted = raw && ownListed == null ? recurringPostedListed(raw, patterns, ctx) : null;
    if (posted?.hasOther) {
      shown = posted.listed ?? name;
      out.display_merchant = shown;
    } else {
      out.link_label = { arrow: "≈", text: name, nights: null, inline: !contains(shown, name) };
    }
  }
  return out;
}

/**
 * A checking movement's names outside the expense lines (an income credit, a flows row): the same
 * rule as a checking expense line — «Transf. a <label>» / «Transf. de <label>» when a mail names the
 * counterparty, else the bank's description through the catalog.
 */
export function checkingMovementDisplayNames(
  description: string,
  accountId: number,
  counterparty: TransferCounterpartyDto | undefined,
  ctx: DisplayNameContext
): ExpenseDisplayNames {
  return expenseLineDisplayNames(
    { source: "checking", merchant: description, account_id: accountId, payment_receipt: undefined, transfer_counterparty: counterparty },
    ctx
  );
}

/**
 * A checking movement's shown name outside the expense lines (an income credit, a flows row, a
 * statement row): `checkingMovementDisplayNames` through the one name rule (`expenseShownName.ts`),
 * with the link label beside it.
 */
export function checkingMovementShownName(
  description: string,
  accountId: number,
  counterparty: TransferCounterpartyDto | undefined,
  ctx: DisplayNameContext,
  what: string
): ShownNameFields & { link_label?: ExpenseLinkLabel } {
  const names = checkingMovementDisplayNames(description, accountId, counterparty, ctx);
  return {
    ...shownNameFields({ merchant: description, ...names }, what),
    ...(names.link_label ? { link_label: names.link_label } : {}),
  };
}

/** Every line with the names it shows (last step of the expense lines). */
export function withExpenseDisplayNames<L extends ExpenseLineRecurring>(lines: L[]): L[] {
  if (lines.length === 0) return lines;
  const ctx = loadDisplayNameContext(lines);
  return lines.map((l) => {
    const names = expenseLineDisplayNames(l, ctx);
    return Object.keys(names).length > 0 ? { ...l, ...names } : l;
  });
}
