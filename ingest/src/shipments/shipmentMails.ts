/**
 * Store and courier mails about goods on their way → `purchase.shipments` (docs/deliveries-plan.md
 * §2.2), one payload per mail. One decoder per sender; a mail from the sender that says nothing
 * about a delivery decodes to null, one this decoder cannot read throws. The receipt decoders
 * (`payments/paymentReceiptMails.ts`) are a separate reading of some of the same mails and are not
 * touched by this one.
 *
 * - **miCoca-Cola** (`contacto@micoca-cola.cl`): the paid order's confirmation states «Fecha de
 *   compra» and «Fecha de entrega dd/mm/yyyy»; one shipment.
 * - **DispatchTrack** (`no-reply@dtmail.dispatchtrack.io`, delivering for miCoca-Cola): «Tu pedido
 *   <n> … está en camino» («ha sido despachado, ¡Prepárate para recibirlo hoy!») and «… prepárate
 *   para recibir tu pedido» («llegará pronto») = in transit, today; «Ya entregamos tu pedido <n>» =
 *   delivered. Its number is miCoca-Cola's with the dash removed, which is the order key.
 * - **Apple Store Chile** (`order_acknowledgment@orders.apple.com`): «Estamos procesando tu pedido»
 *   lists «Envío N … Entrega: <weekday> <d> <Mon> por <method> <items>» per shipment (no year: the
 *   next such date on or after the mail's day); «Tu pedido está en camino» names the items shipped,
 *   «Transportista <name>» and «Número de referencia <n>».
 * - **EDEN** (store `eden`, two senders): Sandbag's shop mails (`orders@sandbaguk.com`) — «Order <n>
 *   confirmed» prints the order day as mm/dd/yyyy and the items, no delivery day; «A shipment from
 *   order <n> is on the way» lists each item with «Fulfilled Items: a / b», «shipped via <carrier>» and
 *   «The tracking number for these items is <n>.» Emerald Fulfillment's Shopify mails
 *   (`eden@emeraldfulfillment.com`) — «A shipment from order <n> is on the way» / «… has been
 *   delivered» print «<carrier> tracking number: <n>» and «Items in this shipment … × q». No mail
 *   states a delivery day.
 * - **Mercado Libre** (`mercadolibre.cl` / `.com`, three senders): «Compraste <product>» (the order,
 *   sent when it is placed), «Tu compra está en camino», «Ya puedes retirar tu compra en <point>» and
 *   «Recibiste / Llegó tu compra, ¡que la disfrutes!». The mails print no order number: the purchase
 *   id is only in their links (`my_purchases/<id>`, `purchaseId=<id>`), and it is the order. One
 *   shipment per purchase: a purchase from several sellers comes as several packages, each with its
 *   own delivered mail, but the order mail names none of them, so the first delivered mail closes it.
 * - **Amazon** (store `amazon`, two senders): `auto-confirm@amazon.com`'s «Ordered: "<item>"» /
 *   «Ordered 3 items: <categories>» is the order (its «Arriving <Month> <d>» is Amazon's estimate);
 *   `shipment-tracking@amazon.com`'s «Shipped: …» / «Shipped 3 items: <titles>» is one shipment of it, with its own «Arriving» day.
 *   Neither prints a tracking number or carrier: the number is read from Amazon's tracking page, a
 *   later step. One order mail makes one shipment; a shipped mail finds it by its only shipment, so
 *   an order split into several packages stops at the server (no single shipment is named).
 */
import {
  addDaysIso,
  calendarDateIso,
  monthFromSpanishName,
  readDeliveryDate,
  weekdayFromSpanishName,
  type CarrierSlug,
  type DeliveryDate,
  type PurchaseShipmentsPayload,
  type YearlessDate,
} from "nw-tracker-contracts";
import type { MailStreamSpec } from "../email/mailCursor.js";
import type { ArchivedMail } from "../email/mailFetcher.js";
import { decodeEntities } from "../payments/paymentReceiptMails.js";

export type ShipmentMailSource = {
  slug: string;
  /** IMAP FROM match (an address or a domain). */
  from: string;
  wantSubject: (subject: string) => boolean;
  decode: (mail: ArchivedMail) => PurchaseShipmentsPayload | null;
  /** Links the decoder reads (`ArchivedMail.links`), when the body's text does not say what it needs. */
  link?: (href: string) => boolean;
};

function fail(mail: ArchivedMail, what: string): never {
  throw new Error(`${mail.sent_at_chile} «${mail.subject}»: ${what}`);
}

function need(mail: ArchivedMail, re: RegExp, what: string): RegExpMatchArray {
  const m = mail.text.match(re);
  if (!m) fail(mail, `no ${what}`);
  return m;
}

/** dd/mm/yyyy → ISO, or throw. */
function ddMmYyyy(mail: ArchivedMail, s: string, what: string): string {
  const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(s);
  const iso = m ? calendarDateIso(Number(m[3]), Number(m[2]), Number(m[1])) : null;
  if (!iso) fail(mail, `${what} «${s}» is not a date`);
  return iso;
}

const mailDay = (mail: ArchivedMail) => mail.sent_at_chile.slice(0, 10);
const orderKeyOf = (ref: string) => ref.replace(/[^A-Za-z0-9]/g, "");
const oneDay = (day: string): DeliveryDate => ({ from: day, to: day, precision: "day" });
/** Subjects may carry folded line breaks («para\rrecibir»). */
const subjectOf = (mail: ArchivedMail) => mail.subject.replace(/\s+/g, " ").trim();

// ─── miCoca-Cola ─────────────────────────────────────────────────────────────

const MICOCA_ORDER_SUBJECT = /^(?:Hemos recibido tu pedido\b.*\bcon [eé]xito|Pago Aprobado - Pedido N)/i;

/** The paid order's confirmation: its delivery day. An unpaid «Hemos recibido» (waiting for the payment) is null. */
export function decodeMiCocaColaShipment(mail: ArchivedMail): PurchaseShipmentsPayload | null {
  if (!MICOCA_ORDER_SUBJECT.test(subjectOf(mail))) return null;
  const t = mail.text;
  if (/esperando la confirmaci[oó]n del pago/i.test(t)) return null;
  const refMatch = need(mail, /Pedido n[º°o]:? ?(\d{10,}(?:-\d+)?)|Detalles del pedido N[º°o] (\d{10,}(?:-\d+)?)/i, "order number");
  const orderRef = refMatch[1] ?? refMatch[2]!;
  const orderedOn = ddMmYyyy(mail, need(mail, /Fecha de compra:? (\d{2}\/\d{2}\/\d{4})/, "purchase day")[1]!, "purchase day");
  const deliveryOn = ddMmYyyy(mail, need(mail, /Fecha de entrega:? (\d{2}\/\d{2}\/\d{4})/, "delivery day")[1]!, "delivery day");
  const items = need(mail, /(?:Detalle del Pedido|Producto\(s\)) (.+?) Subtotal\b/, "order items")[1]!
    .split(/\s(?:\d+ [xX] \$ ?[\d.]+|Cantidad: \d+ \$ ?[\d.]+)(?:\s|$)/)
    .map((x) => x.trim())
    .filter(Boolean);
  if (items.length === 0) fail(mail, "no items");
  return {
    store: "micoca_cola",
    source: "store_mail",
    order_ref: orderRef,
    order_key: orderKeyOf(orderRef),
    ordered_on: orderedOn,
    sent_at_chile: mail.sent_at_chile,
    shipments: [
      {
        shipment_ref: "1",
        label: [...new Set(items)].join(" · ").slice(0, 200),
        date: readDeliveryDate({ kind: "day", date: deliveryOn }, mailDay(mail)),
        carrier: null,
        carrier_printed: null,
        tracking_ref: null,
      },
    ],
    status: null,
  };
}

// ─── DispatchTrack (miCoca-Cola's courier) ───────────────────────────────────

const DISPATCH_SHIPPED_SUBJECT = /^Tu pedido (\d+) de miCoca-Cola\.cl est[aá] en camino/i;
const DISPATCH_ARRIVING_SUBJECT = /^miCoca-Cola\.cl prep[aá]rate para recibir tu pedido/i;
const DISPATCH_DELIVERED_SUBJECT = /Ya entregamos tu pedido (\d+) de miCoca-Cola\.cl/i;

function courierPayload(mail: ArchivedMail, number: string, status: "shipped" | "delivered", date: DeliveryDate | null): PurchaseShipmentsPayload {
  return {
    store: "micoca_cola",
    source: "courier_mail",
    order_ref: null,
    order_key: number,
    ordered_on: null,
    sent_at_chile: mail.sent_at_chile,
    shipments: [{ shipment_ref: "1", label: null, date, carrier: null, carrier_printed: null, tracking_ref: null }],
    status,
  };
}

export function decodeDispatchTrackShipment(mail: ArchivedMail): PurchaseShipmentsPayload | null {
  const subject = subjectOf(mail);
  const delivered = DISPATCH_DELIVERED_SUBJECT.exec(subject);
  if (delivered) return courierPayload(mail, delivered[1]!, "delivered", null);
  const shipped = DISPATCH_SHIPPED_SUBJECT.exec(subject);
  if (shipped) {
    // «ha sido despachado, ¡Prepárate para recibirlo hoy!»: on its way, today.
    const body = need(mail, /Tu pedido (\d+) ha sido despachado/, "despachado line");
    if (body[1] !== shipped[1]) fail(mail, `the body names order ${body[1]}, the subject ${shipped[1]}`);
    const today = /recibirlo hoy/i.test(mail.text);
    return courierPayload(mail, shipped[1]!, "shipped", today ? oneDay(mailDay(mail)) : null);
  }
  if (DISPATCH_ARRIVING_SUBJECT.test(subject)) {
    // «Tu pedido <n> llegará pronto»: within the next half hour.
    const body = need(mail, /Tu pedido (\d+) llegar[aá] pronto/, "llegará pronto line");
    return courierPayload(mail, body[1]!, "shipped", oneDay(mailDay(mail)));
  }
  return null;
}

// ─── Apple Store Chile ───────────────────────────────────────────────────────

const APPLE_PROCESSING_SUBJECT = /^Estamos procesando tu pedido\b/i;
const APPLE_SHIPPED_SUBJECT = /^Tu pedido est[aá] en camino\b/i;

/** The carriers Apple's mails name, as printed → the app's reader. */
const APPLE_CARRIERS: readonly { printed: RegExp; slug: CarrierSlug }[] = [{ printed: /^DHL SUPPLY CHAIN CHILE\b/i, slug: "dhl_supply_chain_cl" }];

/** «29 de noviembre de 2026» or «29 Nov, 2026» → ISO. */
function appleOrderDay(mail: ArchivedMail): string {
  const m = need(mail, /Pedido hecho el:? (\d{1,2})(?: de)? (\p{L}+)\.?,?(?: de)? (\d{4})/u, "order day");
  const month = monthFromSpanishName(m[2]!);
  const iso = month == null ? null : calendarDateIso(Number(m[3]), month, Number(m[1]));
  if (!iso) fail(mail, `order day «${m[0]}» does not read`);
  return iso;
}

function appleOrderRef(mail: ArchivedMail): string {
  return need(mail, /N[uú]mero de pedido:? (W\d{6,})/, "order number")[1]!;
}

/** «Mié 2 Dic» → a yearless date with its weekday. */
function yearless(mail: ArchivedMail, weekday: string, day: string, month: string): YearlessDate {
  const w = weekdayFromSpanishName(weekday);
  const m = monthFromSpanishName(month);
  if (w == null || m == null) fail(mail, `delivery day «${weekday} ${day} ${month}» does not read`);
  return { day: Number(day), month: m, weekday: w };
}

const DAY = String.raw`(\p{L}{3})\.? (\d{1,2}) (\p{L}{3,})\.?`;
/** One «Envío N» block, up to the next one or the end of the shipments list. */
const APPLE_SHIPMENT_BLOCK = new RegExp(
  String.raw`Env[ií]o (\d+):? (?:Env[ií]o: .+? )?Entrega: ${DAY}(?: [-–] ${DAY})? por (.+?)(?= Env[ií]o \d+:? (?:Env[ií]o: .+? )?Entrega:| Descuentos\b| Direcci[oó]n de env[ií]o\b| Art[ií]culos que se enviar[aá]n por email\b| Subtotal\b|$)`,
  "gu"
);

/** «Entrega estándar HomePod mini 2 – Color medianoche 1 $13.083 al mes» → the items' names. */
function appleItemsOf(mail: ArchivedMail, block: string): string {
  const rest = block.replace(/^(?:Entrega|Env[ií]o|Despacho) \p{L}+\s*/u, "");
  const label = rest.split(/\s\d+\s\$|\sCant\.|\s\$/)[0]!.trim();
  if (!label) fail(mail, `no items in «${block.slice(0, 80)}»`);
  return label.slice(0, 200);
}

export function decodeAppleStoreShipment(mail: ArchivedMail): PurchaseShipmentsPayload | null {
  const subject = subjectOf(mail);
  if (APPLE_PROCESSING_SUBJECT.test(subject)) {
    const shipments: PurchaseShipmentsPayload["shipments"] = [];
    for (const m of mail.text.matchAll(APPLE_SHIPMENT_BLOCK)) {
      const from = yearless(mail, m[2]!, m[3]!, m[4]!);
      const date =
        m[5] == null
          ? readDeliveryDate({ kind: "yearless", date: from }, mailDay(mail))
          : readDeliveryDate({ kind: "range", from, to: yearless(mail, m[5], m[6]!, m[7]!) }, mailDay(mail));
      shipments.push({ shipment_ref: m[1]!, label: appleItemsOf(mail, m[8]!), date, carrier: null, carrier_printed: null, tracking_ref: null });
    }
    // An order sent by mail only (a gift card) has no shipment: nothing on its way.
    if (shipments.length === 0) {
      if (/Art[ií]culos que se enviar[aá]n\b(?! por email)/i.test(mail.text)) fail(mail, "shipments listed but none reads");
      return null;
    }
    const ref = appleOrderRef(mail);
    return {
      store: "apple_store",
      source: "store_mail",
      order_ref: ref,
      order_key: ref,
      ordered_on: appleOrderDay(mail),
      sent_at_chile: mail.sent_at_chile,
      shipments,
      status: null,
    };
  }
  if (APPLE_SHIPPED_SUBJECT.test(subject)) {
    // The archived text prints «Transportista: <name> Número de referencia: <n>»; Gmail's plain-text
    // copy drops the colons. Either reads.
    const carriers = [...mail.text.matchAll(/Transportista:? (.+?) N[uú]mero de referencia:? ([A-Za-z0-9-]+)/g)];
    if (carriers.length !== 1) fail(mail, `${carriers.length} carrier blocks (one is read)`);
    const printed = carriers[0]![1]!.trim();
    const trackingRef = carriers[0]![2]!;
    const known = APPLE_CARRIERS.find((c) => c.printed.test(printed));
    const shippedPart = need(mail, /Enviado\(s\) .+? por \S+ \p{L}+ (.+?) Direcci[oó]n de env[ií]o/u, "shipped items")[1]!;
    const items = shippedPart
      .replace(/https?:\/\/\S+/g, " ")
      .replace(/Seguimiento del env[ií]o|Firma requerida/gi, " ")
      .split(/\sCant\. \d+/)
      .map((x) => x.replace(/\s+/g, " ").trim())
      .filter(Boolean);
    if (items.length === 0) fail(mail, "no shipped items");
    const ref = appleOrderRef(mail);
    return {
      store: "apple_store",
      source: "store_mail",
      order_ref: ref,
      order_key: ref,
      ordered_on: appleOrderDay(mail),
      sent_at_chile: mail.sent_at_chile,
      shipments: [
        {
          shipment_ref: null,
          label: items.join(" · ").slice(0, 200),
          date: null,
          carrier: known?.slug ?? null,
          carrier_printed: known ? null : printed.slice(0, 120),
          tracking_ref: trackingRef,
        },
      ],
      status: "shipped",
    };
  }
  return null;
}

// ─── EDEN (Sandbag shop, Emerald Fulfillment) ────────────────────────────────

const EDEN_CONFIRMED_SUBJECT = /^Order ([A-Z]{2,}\d+) confirmed$/i;
const EDEN_SHIPMENT_SUBJECT = /^A shipment from order ([A-Z]{2,}\d+) (is on the way|has been delivered)$/i;

/** The days between two ISO days. */
function daysApart(a: string, b: string): number {
  return Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86_400_000;
}

/**
 * Sandbag's item rows: «<name> Quantity[ Ordered]: q[ Fulfilled Items: a / b] Price: $x Subtotal: $y»,
 * after «Item Subtotal». A shipping mail keeps the items with something fulfilled.
 */
function sandbagItems(mail: ArchivedMail, shipped: boolean): string[] {
  const start = mail.text.indexOf("Item Subtotal ");
  if (start < 0) fail(mail, "no item list");
  const rows = [
    ...mail.text
      .slice(start + "Item Subtotal ".length)
      .matchAll(/(.+?) Quantity(?: Ordered)?: (\d+)(?: Fulfilled Items: (\d+) \/ (\d+))? Price: \S+ Subtotal: \S+ ?/g),
  ];
  if (rows.length === 0) fail(mail, "no items");
  if (shipped && rows.some((r) => r[3] == null)) fail(mail, "an item without «Fulfilled Items»");
  return rows.filter((r) => !shipped || Number(r[3]) > 0).map((r) => r[1]!.trim());
}

function edenPayload(
  mail: ArchivedMail,
  ref: string,
  orderedOn: string | null,
  items: string[],
  carrierPrinted: string | null,
  trackingRef: string | null,
  status: PurchaseShipmentsPayload["status"]
): PurchaseShipmentsPayload {
  if (items.length === 0) fail(mail, "no items in this shipment");
  return {
    store: "eden",
    source: "store_mail",
    order_ref: ref,
    order_key: orderKeyOf(ref),
    ordered_on: orderedOn,
    sent_at_chile: mail.sent_at_chile,
    shipments: [
      {
        shipment_ref: null,
        label: items.join(" · ").slice(0, 200),
        date: null,
        carrier: null,
        carrier_printed: carrierPrinted?.slice(0, 120) ?? null,
        tracking_ref: trackingRef,
      },
    ],
    status,
  };
}

/** Sandbag's shop mails for EDEN: the order's confirmation and its shipping mail. */
export function decodeSandbagEdenShipment(mail: ArchivedMail): PurchaseShipmentsPayload | null {
  const subject = subjectOf(mail);
  const confirmed = EDEN_CONFIRMED_SUBJECT.exec(subject);
  if (confirmed) {
    const ref = confirmed[1]!;
    // «Order <n> 09/02/2026» is month/day: held to the mail's own day, which tells it from day/month.
    const m = need(mail, new RegExp(String.raw`Order ${ref} (\d{2})/(\d{2})/(\d{4})`), "order day");
    const orderedOn = calendarDateIso(Number(m[3]), Number(m[1]), Number(m[2]));
    if (!orderedOn || daysApart(orderedOn, mailDay(mail)) > 1) fail(mail, `order day «${m[1]}/${m[2]}/${m[3]}» is not the mail's day as month/day`);
    return edenPayload(mail, ref, orderedOn, sandbagItems(mail, false), null, null, null);
  }
  const shipment = EDEN_SHIPMENT_SUBJECT.exec(subject);
  if (shipment) {
    if (!/^is on the way$/i.test(shipment[2]!)) fail(mail, "Sandbag's delivered mail is not known yet");
    const ref = shipment[1]!;
    if (!new RegExp(String.raw`\bitems from order ${ref} have now been shipped`).test(mail.text)) fail(mail, `the body does not say order ${ref} shipped`);
    const carrier = need(mail, /shipped via (.+?) to the following address/, "carrier")[1]!.trim();
    const tracking = need(mail, /The tracking number for these items is ([A-Za-z0-9-]{4,40})\./, "tracking number")[1]!;
    return edenPayload(mail, ref, null, sandbagItems(mail, true), carrier, tracking, "shipped");
  }
  return null;
}

/** Emerald Fulfillment's Shopify mails for EDEN: a shipment on its way, a shipment delivered. */
export function decodeEmeraldEdenShipment(mail: ArchivedMail): PurchaseShipmentsPayload | null {
  const shipment = EDEN_SHIPMENT_SUBJECT.exec(subjectOf(mail));
  if (!shipment) return null;
  const ref = shipment[1]!;
  if (need(mail, /\bOrder ([A-Z]{2,}\d+)\b/, "order number")[1] !== ref) fail(mail, `the body names another order than ${ref}`);
  // «DHL Express tracking number: <n>»: the carrier is the capitalised words right before it.
  const tracking = mail.text.match(/((?:\p{Lu}[\p{L}&.-]* ){0,3}\p{Lu}[\p{L}&.-]*) tracking number: ([A-Za-z0-9-]{4,40})\b/u);
  if (!tracking && /tracking number:/i.test(mail.text)) fail(mail, "a tracking number whose carrier does not read");
  const list = need(mail, /Items in this shipment (.+?) If you have any questions\b/, "items in this shipment")[1]!;
  // «<name> × q» per item. What the last quantity leaves is the last item's variant (a size) and
  // is dropped; an earlier item's variant cannot be told from the next name and stays in it.
  const parts = list.split(/ × \d+(?: |$)/);
  if (parts.length < 2) fail(mail, `no «× quantity» in «${list.slice(0, 80)}»`);
  const items = parts.slice(0, -1).map((x) => x.trim());
  const delivered = /delivered$/i.test(shipment[2]!);
  return edenPayload(mail, ref, null, items, tracking?.[1]!.trim() ?? null, tracking?.[2] ?? null, delivered ? "delivered" : "shipped");
}

// ─── Mercado Libre ───────────────────────────────────────────────────────────

const ML_ORDER_SUBJECT = /^Compraste (?:\d+ unidades de )?(.+)$/i;
const ML_SHIPPED_SUBJECT = /^Tu compra est[aá] en camino\b/i;
const ML_PICKUP_SUBJECT = /^Ya puedes retirar tu compra\b/i;
const ML_DELIVERED_SUBJECT = /^(?:Recibiste|Lleg[oó]) tu compra, ¡que la disfrutes!/i;
/** The links that name the purchase. */
const ML_PURCHASE_LINK = /\/my_purchases\/(\d{10,})(?:[/?#]|$)|[?&]purchaseId=(\d{10,})(?:&|$)/;

/** The one purchase the mail's links name. */
function mercadoLibrePurchase(mail: ArchivedMail): string {
  if (!mail.links) fail(mail, "archived without its links");
  const ids = new Set(mail.links.map((l) => ML_PURCHASE_LINK.exec(l)).flatMap((m) => (m ? [m[1] ?? m[2]!] : [])));
  if (ids.size !== 1) fail(mail, ids.size === 0 ? "no purchase id in its links" : `several purchase ids in its links: ${[...ids].join(", ")}`);
  return [...ids][0]!;
}

/** A Spanish «26 de junio» with the weekday printed before it. */
function mlYearless(mail: ArchivedMail, weekday: string | null, day: string, month: string): YearlessDate {
  const m = monthFromSpanishName(month);
  const w = weekday == null ? null : weekdayFromSpanishName(weekday);
  if (m == null || (weekday != null && w == null)) fail(mail, `delivery day «${weekday ?? ""} ${day} de ${month}» does not read`);
  return { day: Number(day), month: m, weekday: w };
}

/**
 * The day the mail says the purchase arrives: «Llega hoy», «Llega mañana», «Llega el lunes», «Llega
 * entre el 27 y 28 de febrero», «Tu compra llega a <point> el viernes 26 de junio»; null when it says
 * it will tell later («Te avisaremos cuando…»). The preheader repeats the phrase: two different
 * phrasings throw. Mojibake (an accent read as «�») is tolerated where an accent can stand.
 */
function mercadoLibreArrival(mail: ArchivedMail): DeliveryDate | null {
  const day = mailDay(mail);
  const t = mail.text;
  const read = new Map<string, DeliveryDate>();
  for (const m of t.matchAll(/\bLlega (hoy|ma.ana)\b/gi)) read.set(m[0].toLowerCase(), oneDay(/hoy/i.test(m[1]!) ? day : addDaysIso(day, 1)));
  for (const m of t.matchAll(/\bLlega el (\p{L}+)\b(?! \d)/giu)) {
    const w = weekdayFromSpanishName(m[1]!);
    if (w == null) fail(mail, `«${m[0]}» does not read`);
    read.set(m[0].toLowerCase(), readDeliveryDate({ kind: "weekday", weekday: w }, day));
  }
  for (const m of t.matchAll(/\bLlega entre el (\d{1,2}) y (?:el )?(\d{1,2}) de (\p{L}+)/giu)) {
    read.set(m[0].toLowerCase(), readDeliveryDate({ kind: "range", from: mlYearless(mail, null, m[1]!, m[3]!), to: mlYearless(mail, null, m[2]!, m[3]!) }, day));
  }
  for (const m of t.matchAll(/\bTu compra llega a .{1,120}? el (\p{L}+) (\d{1,2}) de (\p{L}+)/giu)) {
    read.set(`a ${m[1]} ${m[2]} ${m[3]}`.toLowerCase(), readDeliveryDate({ kind: "yearless", date: mlYearless(mail, m[1]!, m[2]!, m[3]!) }, day));
  }
  const dates = [...new Map([...read.values()].map((d) => [`${d.from}|${d.to}|${d.precision}`, d])).values()];
  if (dates.length > 1) fail(mail, `several arrival days: ${[...read.keys()].join(" / ")}`);
  if (dates.length === 1) return dates[0]!;
  if (/Te avisaremos (?:cuando|en cuanto)/i.test(t)) return null;
  fail(mail, "no arrival day and no «Te avisaremos»");
}

/** What the mail says is in the package, for humans (the titles come cut, «…»). */
function mercadoLibreLabel(mail: ArchivedMail, subject: string): string {
  const order = ML_ORDER_SUBJECT.exec(subject);
  const t = mail.text;
  const printed =
    order?.[1] ??
    /(?:¡En camino!|\bEn camino) (.+?) (?:Llega\b|Tu compra llega\b)/.exec(t)?.[1] ??
    /\bLleg. (.+?) Retira tu compra\b/.exec(t)?.[1] ??
    /\bRecibiste (.+?)\. Entregamos\b/.exec(t)?.[1] ??
    /\bYa tienes tus? (.+?) Lleg. tu compra\b/.exec(t)?.[1];
  if (!printed) fail(mail, "no product named");
  return printed.trim().slice(0, 200);
}

/**
 * Mercado Libre's order and shipping mails (store `mercadolibre`). The order mail is sent when the
 * purchase is placed, so its day is the order's. «…palabra clave» (a code for the courier) and any
 * other subject are null.
 */
export function decodeMercadoLibreShipment(mail: ArchivedMail): PurchaseShipmentsPayload | null {
  const subject = subjectOf(mail);
  const order = ML_ORDER_SUBJECT.test(subject);
  const shipped = ML_SHIPPED_SUBJECT.test(subject);
  const pickup = ML_PICKUP_SUBJECT.test(subject);
  const delivered = ML_DELIVERED_SUBJECT.test(subject);
  if (!order && !shipped && !pickup && !delivered) return null;
  const purchase = mercadoLibrePurchase(mail);
  // At the pickup point: waiting there from today. Delivered: the mail's «Entregamos el 6 de
  // noviembre» is not read as a date (a mail after midnight would land it a year ahead).
  const date = order || shipped ? mercadoLibreArrival(mail) : pickup ? oneDay(mailDay(mail)) : null;
  return {
    store: "mercadolibre",
    source: "store_mail",
    order_ref: purchase,
    order_key: purchase,
    ordered_on: order ? mailDay(mail) : null,
    sent_at_chile: mail.sent_at_chile,
    shipments: [{ shipment_ref: "1", label: mercadoLibreLabel(mail, subject), date, carrier: null, carrier_printed: null, tracking_ref: null }],
    status: delivered ? "delivered" : order ? null : "shipped",
  };
}

// ─── Amazon ──────────────────────────────────────────────────────────────────

const AMAZON_ORDER_SUBJECT = /^Ordered(?::| \d+ items?:) /;
const AMAZON_SHIPPED_SUBJECT = /^Shipped(?::| \d+ items?:) /;
const ENGLISH_MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

function englishMonth(mail: ArchivedMail, name: string): number {
  const i = ENGLISH_MONTHS.indexOf(name.toLowerCase());
  if (i < 0) fail(mail, `«${name}» is not a month`);
  return i + 1;
}

/** «Arriving January 8» (a day) or «Arriving January 8 - January 12» / «… 8 - 12» (a range), no year. */
function amazonArrival(mail: ArchivedMail, t: string): DeliveryDate {
  const m = /\bArriving:? ([A-Z][a-z]+) (\d{1,2})(?: ?[-–] ?(?:([A-Z][a-z]+) )?(\d{1,2}))?(?!\d)/.exec(t);
  if (!m) fail(mail, "no «Arriving <month> <day>»");
  const from = { day: Number(m[2]), month: englishMonth(mail, m[1]!) };
  if (m[4] == null) return readDeliveryDate({ kind: "yearless", date: from }, mailDay(mail));
  return readDeliveryDate({ kind: "range", from, to: { day: Number(m[4]), month: m[3] ? englishMonth(mail, m[3]) : from.month } }, mailDay(mail));
}

/** What the subject says is in it: the quoted item (cut by Amazon, «…»), or «3 items: <categories>». */
function amazonLabel(mail: ArchivedMail, subject: string): string {
  const printed = subject.replace(/^(?:Ordered|Shipped): ?|^(?:Ordered|Shipped) (?=\d+ items?:)/, "").replace(/^"(.*)"$/, "$1").trim();
  if (!printed) fail(mail, "no item named in the subject");
  return printed.slice(0, 200);
}

/** Amazon's order confirmation and shipping mails, one shipment per order (see the header). */
export function decodeAmazonShipment(mail: ArchivedMail): PurchaseShipmentsPayload | null {
  const subject = subjectOf(mail);
  const order = AMAZON_ORDER_SUBJECT.test(subject);
  const shipped = AMAZON_SHIPPED_SUBJECT.test(subject);
  if (!order && !shipped) return null;
  const t = decodeEntities(mail.text).replace(/\s+/g, " ");
  const ref = need({ ...mail, text: t }, /Order #[^\d]{0,4}(\d{3}-\d{7}-\d{7})/, "order number")[1]!;
  return {
    store: "amazon",
    source: "store_mail",
    order_ref: ref,
    order_key: orderKeyOf(ref),
    ordered_on: order ? mailDay(mail) : null,
    sent_at_chile: mail.sent_at_chile,
    shipments: [{ shipment_ref: order ? "1" : null, label: amazonLabel(mail, subject), date: amazonArrival(mail, t), carrier: null, carrier_printed: null, tracking_ref: null }],
    status: shipped ? "shipped" : null,
  };
}

export const SHIPMENT_MAIL_SOURCES: readonly ShipmentMailSource[] = [
  { slug: "micoca_cola", from: "contacto@micoca-cola.cl", wantSubject: (s) => MICOCA_ORDER_SUBJECT.test(s.replace(/\s+/g, " ")), decode: decodeMiCocaColaShipment },
  {
    slug: "dispatchtrack",
    from: "dtmail.dispatchtrack.io",
    wantSubject: (s) => /miCoca-Cola\.cl/i.test(s),
    decode: decodeDispatchTrackShipment,
  },
  {
    slug: "apple_store",
    from: "order_acknowledgment@orders.apple.com",
    wantSubject: (s) => APPLE_PROCESSING_SUBJECT.test(s) || APPLE_SHIPPED_SUBJECT.test(s),
    decode: decodeAppleStoreShipment,
  },
  {
    slug: "eden_sandbag",
    from: "orders@sandbaguk.com",
    wantSubject: (s) => EDEN_CONFIRMED_SUBJECT.test(s.replace(/\s+/g, " ").trim()) || EDEN_SHIPMENT_SUBJECT.test(s.replace(/\s+/g, " ").trim()),
    decode: decodeSandbagEdenShipment,
  },
  {
    slug: "eden_emerald",
    from: "eden@emeraldfulfillment.com",
    wantSubject: (s) => EDEN_SHIPMENT_SUBJECT.test(s.replace(/\s+/g, " ").trim()),
    decode: decodeEmeraldEdenShipment,
  },
  {
    slug: "mercadolibre",
    from: "mercadolibre",
    wantSubject: (s) => [ML_ORDER_SUBJECT, ML_SHIPPED_SUBJECT, ML_PICKUP_SUBJECT, ML_DELIVERED_SUBJECT].some((re) => re.test(s.replace(/\s+/g, " ").trim())),
    decode: decodeMercadoLibreShipment,
    link: (href) => ML_PURCHASE_LINK.test(href),
  },
  { slug: "amazon_order", from: "auto-confirm@amazon.com", wantSubject: (s) => AMAZON_ORDER_SUBJECT.test(s.replace(/\s+/g, " ").trim()), decode: decodeAmazonShipment },
  { slug: "amazon_shipment", from: "shipment-tracking@amazon.com", wantSubject: (s) => AMAZON_SHIPPED_SUBJECT.test(s.replace(/\s+/g, " ").trim()), decode: decodeAmazonShipment },
];

/** What a shipment mailer's mails are searched and staged by. */
export const shipmentArchiveSpec = (source: ShipmentMailSource) => ({
  from: source.from,
  label: `${source.slug} shipment mails`,
  wantSubject: source.wantSubject,
  dir: "shipment-mails",
  ...(source.link ? { link: source.link } : {}),
});

/**
 * How far back a shipment stream's first read goes (and its normal window). A purchase older than
 * this is long delivered, and with no mail that closes it (Amazon's) it would stay open for good,
 * so the first read of a new stream must not take the mailbox's whole history.
 */
export const SHIPMENT_FIRST_READ_DAYS = 45;

/** The mail stream a shipment mailer is read as (`shipment-mails/<slug>`). */
export function shipmentStreamSpec(source: ShipmentMailSource, bootstrapDays: number): MailStreamSpec {
  return { ...shipmentArchiveSpec(source), stream: `shipment-mails/${source.slug}`, bootstrapDays, fullHistoryDays: SHIPMENT_FIRST_READ_DAYS };
}
