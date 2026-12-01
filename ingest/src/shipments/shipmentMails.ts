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
 */
import {
  calendarDateIso,
  monthFromSpanishName,
  readDeliveryDate,
  weekdayFromSpanishName,
  type CarrierSlug,
  type DeliveryDate,
  type PurchaseShipmentsPayload,
  type YearlessDate,
} from "nw-tracker-contracts";
import type { ArchivedMail } from "../email/mailFetcher.js";

export type ShipmentMailSource = {
  slug: string;
  /** IMAP FROM match (an address or a domain). */
  from: string;
  wantSubject: (subject: string) => boolean;
  decode: (mail: ArchivedMail) => PurchaseShipmentsPayload | null;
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
];
