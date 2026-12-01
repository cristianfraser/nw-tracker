import { describe, expect, it } from "vitest";
import { purchaseShipmentsKind, readCaseFile, readDeliveryDate, type ReadDeliveryDate, type StatedDeliveryDate } from "nw-tracker-contracts";
import type { ArchivedMail } from "../email/mailFetcher.js";
import { decodeAppleStoreShipment, decodeDispatchTrackShipment, decodeMiCocaColaShipment } from "./shipmentMails.js";

/** Synthetic mails in the archived text's shape (HTML stripped, whitespace collapsed); no real order or person. */
const mail = (subject: string, text: string, sent = "2096-11-29 17:45"): ArchivedMail => ({
  message_id: `<vitest-${subject.length}-${text.length}@test>`,
  sent_at_chile: sent,
  from: "test@example.invalid",
  subject,
  text,
});

const valid = (p: unknown) => purchaseShipmentsKind.payload.parse(p);

describe("delivery dates in ingest (data/deliveryDateCases.json)", () => {
  type Case = { name: string; mail_day: string; stated: StatedDeliveryDate; expect?: ReadDeliveryDate; throws?: string };
  for (const c of readCaseFile<Case[]>("deliveryDateCases.json")) {
    it(c.name, () => {
      if (c.throws) expect(() => readDeliveryDate(c.stated, c.mail_day)).toThrow(c.throws);
      else expect(readDeliveryDate(c.stated, c.mail_day)).toEqual(c.expect);
    });
  }
});

describe("miCoca-Cola's confirmation", () => {
  const confirmation = (extra = "") =>
    mail(
      "Hemos recibido tu pedido 9990000000001-01 con éxito!",
      `¡Hola Persona! Tu pago fue aprobado y tu compra ha sido confirmada ${extra} Detalles del pedido Nº 9990000000001-01 Fecha de compra 21/10/2096 ` +
        `Fecha de entrega 23/10/2096 Recibe Persona Dirección Calle Uno 1. Tipo de entrega Despacho a domicilio Medio de pago Visa ` +
        `Producto(s) Bebida Sintética 24 x 237 ml. Cantidad: 2 $ 7.418 Agua Sintética 1,5 L Cantidad: 1 $ 1.200 Subtotal: 16.036 Descuentos: 0 Despacho: 0 Total: 16.036`,
      "2096-10-21 01:20"
    );

  it("reads the order, the purchase day and the delivery day", () => {
    expect(valid(decodeMiCocaColaShipment(confirmation()))).toEqual({
      store: "micoca_cola",
      source: "store_mail",
      order_ref: "9990000000001-01",
      order_key: "999000000000101",
      ordered_on: "2096-10-21",
      sent_at_chile: "2096-10-21 01:20",
      shipments: [
        {
          shipment_ref: "1",
          label: "Bebida Sintética 24 x 237 ml. · Agua Sintética 1,5 L",
          date: { from: "2096-10-23", to: "2096-10-23", precision: "day" },
          carrier: null,
          carrier_printed: null,
          tracking_ref: null,
        },
      ],
      status: null,
    });
  });

  it("leaves an unpaid order and other subjects alone, and throws on a confirmation without a delivery day", () => {
    expect(decodeMiCocaColaShipment(confirmation("Estamos esperando la confirmación del pago"))).toBeNull();
    expect(decodeMiCocaColaShipment(mail("Tu pedido fue cancelado", "…"))).toBeNull();
    const noDay = mail("Hemos recibido tu pedido 9990000000001-01 con éxito!", "Detalles del pedido Nº 9990000000001-01 Fecha de compra 21/10/2096 Producto(s) Algo Cantidad: 1 $ 1 Subtotal: 1");
    expect(() => decodeMiCocaColaShipment(noDay)).toThrow(/no delivery day/);
  });
});

describe("DispatchTrack's mails for miCoca-Cola", () => {
  it("reads «despachado … hoy» as in transit today, joined by the dashless number", () => {
    const p = decodeDispatchTrackShipment(
      mail(
        "Tu pedido 999000000000101 de miCoca-Cola.cl está en camino",
        "¡Hola Persona! Tu pedido 999000000000101 ha sido despachado, ¡Prepárate para recibirlo hoy! Si compraste productos Retornables … Seguir tu pedido",
        "2096-10-23 09:12"
      )
    );
    expect(valid(p)).toMatchObject({
      source: "courier_mail",
      order_key: "999000000000101",
      order_ref: null,
      status: "shipped",
      shipments: [{ shipment_ref: "1", date: { from: "2096-10-23", to: "2096-10-23", precision: "day" } }],
    });
  });

  it("reads «llegará pronto» (a folded subject) and «Ya entregamos»", () => {
    expect(
      decodeDispatchTrackShipment(mail("miCoca-Cola.cl prepárate para\rrecibir tu pedido", "¡Tu pedido llegará dentro de los próximos 30 minutos! Tu pedido 999000000000101 llegará pronto, ¡Prepárate para recibirlo!", "2096-10-23 13:42"))
    ).toMatchObject({ order_key: "999000000000101", status: "shipped" });
    expect(valid(decodeDispatchTrackShipment(mail("¡Califícanos! Ya entregamos tu pedido 999000000000101 de miCoca-Cola.cl", "¡Hola Persona! Ver detalles", "2096-10-23 13:53"))))
      .toMatchObject({ order_key: "999000000000101", status: "delivered", shipments: [{ date: null }] });
  });

  it("throws when the body names another order than the subject", () => {
    expect(() =>
      decodeDispatchTrackShipment(mail("Tu pedido 111 de miCoca-Cola.cl está en camino", "Tu pedido 222 ha sido despachado, ¡Prepárate para recibirlo hoy!"))
    ).toThrow(/names order 222/);
  });
});

describe("Apple Store Chile", () => {
  const processing = mail(
    "Estamos procesando tu pedido - W0000000001",
    "Gracias por preferirnos. Te notificaremos cuando enviemos tu pedido. Número de pedido: W0000000001 Pedido hecho el: 29 de noviembre de 2096 " +
      "Artículos que se enviarán Envío 1 Envío: 1 día hábil Entrega: Dom 2 Dic por Entrega estándar Parlante Sintético – Color medianoche 1 $13.083 al mes " +
      "Envío 2 Entrega: Mié 2 Ene - Vie 4 Ene por Entrega estándar Cable Sintético (1 m) 1 $19.990 " +
      "Descuentos promocionales -$23.000 Dirección de envío Persona Calle Uno 1 Subtotal: $179.990"
  );

  it("reads a shipment per «Envío», the yearless day after the mail and a range across New Year", () => {
    expect(valid(decodeAppleStoreShipment(processing))).toEqual({
      store: "apple_store",
      source: "store_mail",
      order_ref: "W0000000001",
      order_key: "W0000000001",
      ordered_on: "2096-11-29",
      sent_at_chile: "2096-11-29 17:45",
      shipments: [
        { shipment_ref: "1", label: "Parlante Sintético – Color medianoche", date: { from: "2096-12-02", to: "2096-12-02", precision: "day" }, carrier: null, carrier_printed: null, tracking_ref: null },
        { shipment_ref: "2", label: "Cable Sintético (1 m)", date: { from: "2097-01-02", to: "2097-01-04", precision: "range" }, carrier: null, carrier_printed: null, tracking_ref: null },
      ],
      status: null,
    });
  });

  it("reads the shipping mail's items, carrier and reference number", () => {
    const shipped = mail(
      "Tu pedido está en camino. Pedido W0000000001",
      "Información del pedido y de seguimiento. Número de pedido: W0000000001 Pedido hecho el: 29 Nov, 2096 Artículos que se enviarán Enviado(s) 01 Dic, 2096 " +
        "por Entrega estándar Seguimiento del envío https://store.example.invalid/vieworder/W0000000001 Firma requerida Parlante Sintético – Color medianoche Cant. 1 " +
        "Dirección de envío Persona Calle Uno 1 Transportista DHL SUPPLY CHAIN CHILE SA Número de referencia SYNTH0000001 https://store.example.invalid/x",
      "2096-12-01 12:05"
    );
    expect(valid(decodeAppleStoreShipment(shipped))).toMatchObject({
      ordered_on: "2096-11-29",
      status: "shipped",
      shipments: [{ shipment_ref: null, label: "Parlante Sintético – Color medianoche", carrier: "dhl_supply_chain_cl", carrier_printed: null, tracking_ref: "SYNTH0000001" }],
    });
    // The archived mail's layout: colons after the labels, the contact line before the carrier.
    const archived = mail(
      shipped.subject,
      "Información del pedido y de seguimiento. Número de pedido: W0000000001 Pedido hecho el: 29 Nov, 2096 Artículos que se enviarán Enviado(s) 01 Dic, 2096 " +
        "por Entrega estándar Seguimiento del envío Firma requerida Parlante Sintético – Color medianoche Cant. 1 Dirección de envío: Persona Calle Uno 1 Chile " +
        "Contacto para las notificaciones de entrega: persona@example.invalid Transportista: DHL SUPPLY CHAIN CHILE SA Número de referencia: SYNTH0000001 " +
        "Te enviaremos la boleta o factura por email luego de 2 o 3 días hábiles a partir del envío de tu pedido.",
      shipped.sent_at_chile
    );
    expect(valid(decodeAppleStoreShipment(archived))).toMatchObject({
      status: "shipped",
      shipments: [{ label: "Parlante Sintético – Color medianoche", carrier: "dhl_supply_chain_cl", tracking_ref: "SYNTH0000001" }],
    });
    const otherCarrier = mail(shipped.subject, shipped.text.replace("DHL SUPPLY CHAIN CHILE SA", "TRANSPORTES SINTETICOS SPA"), shipped.sent_at_chile);
    expect(decodeAppleStoreShipment(otherCarrier)?.shipments[0]).toMatchObject({ carrier: null, carrier_printed: "TRANSPORTES SINTETICOS SPA", tracking_ref: "SYNTH0000001" });
  });

  it("throws on a weekday that is not the date's, and leaves an e-mail-only order alone", () => {
    expect(() => decodeAppleStoreShipment(mail(processing.subject, processing.text.replace("Dom 2 Dic", "Jue 2 Dic")))).toThrow(/printed weekday/);
    expect(
      decodeAppleStoreShipment(mail(processing.subject, "Número de pedido: W0000000002 Pedido hecho el: 29 de noviembre de 2096 Artículos que se enviarán por email Gift Card $23.000"))
    ).toBeNull();
  });
});
