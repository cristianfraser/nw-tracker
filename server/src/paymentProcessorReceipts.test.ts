import { afterEach, describe, expect, it } from "vitest";
import type { PaymentProcessorReceiptsPayload } from "nw-tracker-contracts";
import { db } from "./db.js";
import {
  loadPaymentProcessorReceipts,
  matchPaymentReceipts,
  storePaymentProcessorReceipts,
  type ReceiptCandidateLine,
  type StoredPaymentReceipt,
} from "./paymentProcessorReceipts.js";

const receipt = (id: string, paidAt: string, amount: number, processor = "flow"): StoredPaymentReceipt => ({
  message_id: id,
  processor,
  payee: `payee ${id}`,
  payee_rut: null,
  payee_email: null,
  concept: null,
  order_ref: null,
  paid_at_chile: paidAt,
  statement_descriptor: null,
  installments: null,
  amount,
  currency: "clp",
});
const line = (key: string, on: string, amount: number, merchant: string, extra: Partial<ReceiptCandidateLine> = {}): ReceiptCandidateLine => ({
  source: "cc",
  purchase_key: key,
  amount_clp: amount,
  purchase_on: on,
  merchant,
  line_role: "purchase",
  ...extra,
});

describe("matchPaymentReceipts", () => {
  it("pairs by pesos inside the day window, nearest day first", () => {
    const { byPurchaseKey, unpaired } = matchPaymentReceipts(
      [receipt("a", "2036-09-02 17:09", 120676), receipt("b", "2036-10-01 10:00", 999)],
      [line("k1", "2036-09-02", 120676, "PAGOS.FLOW.CL (WEB)"), line("k2", "2036-09-09", 120676, "PAGOS.FLOW.CL (WEB)"), line("k3", "2036-09-30", 999, "X")]
    );
    expect(byPurchaseKey.get("k1")?.message_id).toBe("a");
    expect(byPurchaseKey.has("k2")).toBe(false);
    expect(byPurchaseKey.get("k3")?.message_id).toBe("b"); // the day before (a mail after midnight)
    expect(unpaired).toEqual({});
  });

  it("pairs identical payments in order and prefers the processor's merchant on a same-day tie", () => {
    const { byPurchaseKey, ambiguous } = matchPaymentReceipts(
      [receipt("a", "2036-04-01 10:00", 200000), receipt("b", "2036-04-01 11:00", 200000), receipt("c", "2036-05-01 10:00", 5000)],
      [
        line("k1", "2036-04-01", 200000, "FLOW*TIENDA.CL"),
        line("k2", "2036-04-01", 200000, "FLOW*TIENDA.CL"),
        line("k3", "2036-05-01", 5000, "SUPERMERCADO"),
        line("k4", "2036-05-01", 5000, "PAGOS.FLOW.CL (WEB)"),
      ]
    );
    expect(ambiguous).toEqual([]);
    expect([byPurchaseKey.get("k1")?.message_id, byPurchaseKey.get("k2")?.message_id].sort()).toEqual(["a", "b"]);
    expect(byPurchaseKey.get("k4")?.message_id).toBe("c");
  });

  it("leaves a tie it cannot break unpaired, and never pairs a cuota line or a credit", () => {
    const { byPurchaseKey, unpaired, ambiguous } = matchPaymentReceipts(
      [receipt("a", "2036-04-01 10:00", 1000), receipt("b", "2036-06-01 10:00", 3000)],
      [
        line("k1", "2036-04-01", 1000, "A"),
        line("k2", "2036-04-01", 1000, "B"),
        line("k3", "2036-06-01", 3000, "PAGOS.FLOW.CL", { line_role: "installment_cuota" }),
        line("k4", "2036-06-01", -3000, "PAGOS.FLOW.CL"),
      ]
    );
    expect(byPurchaseKey.size).toBe(0);
    expect(unpaired).toEqual({ ambiguous: 1, no_line: 1 });
    expect(ambiguous).toHaveLength(1);
  });

  it("pairs an interest plan by the principal its statements print", () => {
    const { byPurchaseKey } = matchPaymentReceipts(
      [receipt("a", "2036-11-08 03:59", 385861)],
      [line("plan", "2036-11-08", 414418, "FLOW *COMUNIDAD", { line_role: "installment_purchase_total", principal_clp: 385861 })]
    );
    expect(byPurchaseKey.get("plan")?.message_id).toBe("a");
  });

  it("pairs a dollar order with the same dollars to the cent, never with pesos", () => {
    const usd = { ...receipt("d", "2036-06-11 21:44", 166.95, "dynavap"), currency: "usd" as const };
    const { byPurchaseKey } = matchPaymentReceipts(
      [usd],
      [
        line("pesos", "2036-06-12", 139, "DYNAVAP LLC"),
        line("cents-off", "2036-06-12", 128000, "DYNAVAP LLC", { amount_usd: 139.3 }),
        line("dollars", "2036-06-12", 128500, "DYNAVAP LLC", { amount_usd: 166.95 }),
      ]
    );
    expect([...byPurchaseKey.keys()]).toEqual(["dollars"]);
  });

  it("pairs a split payment's charges all or none, each with its own line", () => {
    const split = { ...receipt("ml", "2036-04-10 12:00", 15665, "mercadolibre"), charges: [{ amount: 8865, installments: null }, { amount: 6860, installments: null }] };
    const { byPurchaseKey, chargeByPurchaseKey, receiptsPaired } = matchPaymentReceipts(
      [split],
      [line("a", "2036-04-10", 8865, "MERCADOPAGO *SELLERA"), line("b", "2036-04-11", 6860, "MERCADOPAGO *SELLERB"), line("whole", "2036-04-10", 15665, "X")]
    );
    expect(receiptsPaired).toBe(1);
    expect(byPurchaseKey.has("whole")).toBe(false);
    expect(chargeByPurchaseKey.get("a")).toEqual({ position: 1, of: 2 });
    expect(chargeByPurchaseKey.get("b")).toEqual({ position: 2, of: 2 });

    const half = matchPaymentReceipts([split], [line("a", "2036-04-10", 8865, "MERCADOPAGO *SELLERA")]);
    expect(half.byPurchaseKey.size).toBe(0);
    expect(half.unpaired).toEqual({ no_line: 1 });
  });

  it("pairs a receipt with no amount by the store's name or a seller's on the nearest day, after the amounts", () => {
    const amountless = (id: string, paidAt: string, payee = "Mercado Libre") => ({ ...receipt(id, paidAt, 0, "mercadolibre"), amount: null, payee });
    const { byPurchaseKey, ambiguous } = matchPaymentReceipts(
      [amountless("n", "2036-01-20 10:00"), amountless("s", "2036-02-03 10:00", "Tienda Uno SpA"), receipt("amt", "2036-01-20 09:00", 5000, "mercadolibre")],
      [
        line("taken", "2036-01-20", 5000, "MP *MERCADO LIBRE"),
        line("near", "2036-01-21", 84467, "MP *MERCADO LIBRE"),
        line("far", "2036-01-24", 1000, "MERCADOPAGO*MERCADOLIBRE"),
        line("in-person", "2036-01-20", 9000, "MERPAGO*STREAT BURGER"),
        line("seller", "2036-02-03", 22970, "MERCADOPAGO *TIENDAUNO"),
      ]
    );
    expect(ambiguous).toEqual([]);
    expect(byPurchaseKey.get("taken")?.message_id).toBe("amt");
    expect(byPurchaseKey.get("near")?.message_id).toBe("n");
    expect(byPurchaseKey.has("far")).toBe(false);
    expect(byPurchaseKey.has("in-person")).toBe(false);
    expect(byPurchaseKey.get("seller")?.message_id).toBe("s");
  });
});

describe("matchPaymentReceipts: shipments and order confirmations", () => {
  const usd = (id: string, paidAt: string, amount: number, processor: string, order: string, concept: string | null = null): StoredPaymentReceipt => ({
    ...receipt(id, paidAt, amount, processor),
    currency: "usd",
    order_ref: order,
    concept,
  });
  const usdLine = (key: string, on: string, dollars: number) => line(key, on, Math.round(dollars * 900), "AMAZON MKTPL*X1", { amount_usd: dollars });

  it("pairs shipments of one order that no line carries alone with one line of their sum", () => {
    const { byPurchaseKey, receiptsPaired, unpaired } = matchPaymentReceipts(
      [usd("s1", "2036-09-16 14:49", 26.08, "amazon", "114-1", "A"), usd("s2", "2036-09-17 05:23", 28.53, "amazon", "114-1", "B")],
      [usdLine("both", "2036-09-17", 54.61)]
    );
    expect(byPurchaseKey.get("both")).toMatchObject({ amount: 54.61, concept: "A · B", order_ref: "114-1" });
    expect(receiptsPaired).toBe(2);
    expect(unpaired).toEqual({});
  });

  it("reads an order confirmation only for an order none of whose shipments paired, up to 30 days on", () => {
    const { byPurchaseKey, unpaired } = matchPaymentReceipts(
      [
        usd("o1", "2036-03-01 10:00", 50, "amazon_order", "114-1"),
        usd("s1", "2036-03-03 10:00", 50, "amazon", "114-1"),
        usd("o2", "2036-04-01 10:00", 43.58, "amazon_order", "114-2"),
        usd("s2", "2036-04-02 10:00", 150.18, "amazon", "114-2"),
      ],
      [usdLine("ship", "2036-03-03", 50), usdLine("gift-card", "2036-04-20", 43.58)]
    );
    expect(byPurchaseKey.get("ship")?.message_id).toBe("s1");
    expect(byPurchaseKey.get("gift-card")?.message_id).toBe("o2");
    expect(unpaired).toEqual({ no_line: 1 }); // the 150.18 shipment; o1 is not missing a line
  });

  it("adds receipts of one order abroad in their own currency's coins and pairs the line printing that sum", () => {
    const brl = (id: string, paidAt: string, amount: number): StoredPaymentReceipt => ({
      ...receipt(id, paidAt, amount, "uber"),
      currency: "brl",
      order_ref: "uber-trip:2036-10-17 16:07",
    });
    const { byPurchaseKey } = matchPaymentReceipts(
      [brl("b1", "2036-10-17 16:30", 26.08), brl("b2", "2036-10-17 16:40", 28.53)],
      [line("trip", "2036-10-17", 9800, "UBER* TRIP", { amount_usd: 10.9, amount_orig: 54.61 })]
    );
    expect(byPurchaseKey.get("trip")).toMatchObject({ amount: 54.61, currency: "brl" });
  });

  it("refuses to add a receipt amount that is not a whole coin of its currency", () => {
    expect(() =>
      matchPaymentReceipts(
        [usd("s1", "2036-09-16 14:49", 26.085, "amazon", "114-1"), usd("s2", "2036-09-17 05:23", 28.53, "amazon", "114-1")],
        [usdLine("both", "2036-09-17", 54.615)]
      )
    ).toThrow(/26.085 is not a whole coin/);
  });
});

describe("matchPaymentReceipts: Uber trip summaries", () => {
  const trip = (id: string, paidAt: string, amount: number, processor: string, ref: string): StoredPaymentReceipt => ({
    ...receipt(id, paidAt, amount, processor),
    order_ref: ref,
  });

  it("reads a trip summary only when its trip has no paired receipt", () => {
    const { byPurchaseKey, unpaired } = matchPaymentReceipts(
      [
        trip("sum1", "2036-01-11 14:34", 12226, "uber_trip_summary", "t1"),
        trip("rcp1", "2036-01-11 14:45", 12226, "uber", "t1"),
        trip("sum2", "2036-02-03 09:10", 5200, "uber_trip_summary", "t2"),
      ],
      [line("ride1", "2036-01-11", 12226, "UBER *TRIP"), line("ride2", "2036-02-03", 5200, "UBER *TRIP")]
    );
    expect(byPurchaseKey.get("ride1")?.message_id).toBe("rcp1");
    expect(byPurchaseKey.get("ride2")?.message_id).toBe("sum2");
    expect(unpaired).toEqual({});
  });
});

describe("matchPaymentReceipts: peso receipts charged in dollars", () => {
  const fxDay = "2036-03-02";
  afterEach(() => {
    db.prepare(`DELETE FROM fx_daily WHERE date = ?`).run(fxDay);
  });

  it("pairs an Uber peso receipt with a dollar line naming Uber at the day's rate, never an unnamed one", () => {
    db.prepare(`INSERT OR REPLACE INTO fx_daily (date, clp_per_usd) VALUES (?, ?)`).run(fxDay, 800);
    const { byPurchaseKey } = matchPaymentReceipts(
      [receipt("ride", "2036-03-02 10:00", 8000, "uber"), receipt("flow", "2036-03-02 11:00", 8000, "flow")],
      [
        line("other", "2036-03-02", 8100, "SOME SHOP INC", { amount_usd: 10.1 }),
        line("uber", "2036-03-02", 8150, "UBER BV", { amount_usd: 10.2 }),
      ]
    );
    expect(byPurchaseKey.get("uber")?.message_id).toBe("ride");
    expect(byPurchaseKey.has("other")).toBe(false);
  });
});

describe("matchPaymentReceipts: receipts abroad", () => {
  it("pairs a receipt in another currency with the dollar line printing the same original amount, never by conversion", () => {
    const nzd = { ...receipt("nz", "2036-12-03 08:06", 53.4, "uber"), currency: "nzd" };
    const { byPurchaseKey } = matchPaymentReceipts(
      [nzd],
      [
        line("peso", "2036-12-03", 53, "UBER* TRIP"),
        line("other-orig", "2036-12-03", 30000, "UBER* TRIP", { amount_usd: 33.49, amount_orig: 53.41 }),
        line("trip", "2036-12-03", 30100, "UBER* TRIP", { amount_usd: 33.49, amount_orig: 53.4 }),
      ]
    );
    expect([...byPurchaseKey.keys()]).toEqual(["trip"]);
  });
});

describe("matchPaymentReceipts: stays", () => {
  const stay = (id: string, sent: string, amount: number, payee: string, checkIn: string, checkOut: string, descriptor: string | null = null): StoredPaymentReceipt => ({
    ...receipt(id, sent, amount, "booking"),
    currency: "eur",
    payee,
    order_ref: id,
    statement_descriptor: descriptor,
    stay: { check_in: checkIn, check_out: checkOut, city: "Ciudad" },
  });
  const eurLine = (key: string, on: string, eur: number, merchant: string) => line(key, on, Math.round(eur * 1000), merchant, { amount_usd: eur * 1.1, amount_orig: eur });

  it("pairs a stay the property charged at booking or at check-in, weeks after the mail", () => {
    const { byPurchaseKey } = matchPaymentReceipts(
      [stay("s1", "2036-03-01 10:00", 444.71, "Hotel Prueba", "2036-07-08", "2036-07-11")],
      [eurLine("early", "2036-03-02", 444.71, "OTRO"), eurLine("checkin", "2036-07-08", 444.71, "HOTEL PRUEBA")]
    );
    expect(byPurchaseKey.get("checkin")?.message_id).toBe("s1"); // the check-in day itself beats a day after the mail
    const atBooking = matchPaymentReceipts(
      [stay("s1", "2036-03-01 10:00", 444.71, "Hotel Prueba", "2036-07-08", "2036-07-11")],
      [eurLine("early", "2036-03-02", 444.71, "HOTEL PRUEBA")]
    );
    expect(atBooking.byPurchaseKey.get("early")?.message_id).toBe("s1");
    const later = matchPaymentReceipts(
      [stay("s1", "2036-03-01 10:00", 444.71, "Hotel Prueba", "2036-07-08", "2036-07-11")],
      [eurLine("checkin", "2036-07-08", 444.71, "HOTEL PRUEBA")]
    );
    expect(later.byPurchaseKey.get("checkin")?.message_id).toBe("s1");
  });

  it("pairs only a reservation's latest Booking mail", () => {
    const { byPurchaseKey } = matchPaymentReceipts(
      [
        { ...stay("old", "2036-05-01 10:00", 482.81, "Hotel Uno", "2036-06-06", "2036-06-11", "Hotel at Booking.com"), sent_at_chile: "2036-05-01 10:00" },
        // An update restates the reservation, its payment still dated the day it was taken.
        { ...stay("new", "2036-05-01 10:00", 482.81, "Hotel Uno", "2036-06-06", "2036-06-11", "Hotel at Booking.com"), order_ref: "old", sent_at_chile: "2036-05-03 09:00" },
      ],
      [eurLine("paid", "2036-05-01", 482.81, "Hotel at Booking.com")]
    );
    expect(byPurchaseKey.get("paid")?.message_id).toBe("new");
  });

  it("links a stay no line carries at its amount to the lines named like the property during the stay, as a guess", () => {
    const { byPurchaseKey, chargeByPurchaseKey, unpaired } = matchPaymentReceipts(
      [stay("g", "2036-09-01 10:00", 229.68, "Résidence Exemple Prueba", "2036-10-02", "2036-10-06")],
      [
        eurLine("a", "2036-10-02", 69.12, "EXEMPLE PLAGE"),
        eurLine("b", "2036-10-02", 239.36, "EXEMPLE PLAGE"),
        eurLine("other", "2036-10-03", 50, "RESIDENCE OTRA"),
        eurLine("square", "2036-10-03", 40, "TIENDA PRUEBA"),
        eurLine("town", "2036-10-03", 30, "SUPER CIUDAD"),
        eurLine("late", "2036-10-09", 10, "EXEMPLE PLAGE"),
      ]
    );
    expect(byPurchaseKey.get("a")).toMatchObject({ message_id: "g", guess_basis: "stay dates and property name" });
    expect(byPurchaseKey.get("b")?.message_id).toBe("g");
    expect(chargeByPurchaseKey.get("b")).toEqual({ position: 2, of: 2 });
    expect(byPurchaseKey.has("other")).toBe(false);
    expect(byPurchaseKey.has("square")).toBe(false); // «Prueba» is not the name's first word
    expect(byPurchaseKey.has("town")).toBe(false); // the stay's city
    expect(byPurchaseKey.has("late")).toBe(false);
    expect(unpaired).toEqual({});
  });
});

describe("matchPaymentReceipts: tickets", () => {
  it("pairs Paylogic's first mail of an order, the one sent when it was paid", () => {
    const paylogic = (id: string, sent: string): StoredPaymentReceipt => ({
      ...receipt(id, sent, 261.68, "paylogic"),
      currency: "eur",
      order_ref: "99000001",
      sent_at_chile: sent,
    });
    const { byPurchaseKey, unpaired } = matchPaymentReceipts(
      [paylogic("later", "2037-02-19 15:40"), paylogic("first", "2036-12-03 20:13"), paylogic("tickets", "2037-07-08 18:18")],
      [line("k", "2036-12-04", 300000, "PAYLOGIC", { amount_usd: 290.1, amount_orig: 261.68, amount_orig_currency: null })]
    );
    expect(byPurchaseKey.get("k")?.message_id).toBe("first");
    expect(unpaired).toEqual({});
  });

  it("pairs an amountless MercadoLibre receipt with the one MercadoPago-prefixed charge of its window, never with two", () => {
    const amountless: StoredPaymentReceipt = { ...receipt("n", "2036-03-10 15:03", 0, "mercadolibre"), amount: null };
    const one = matchPaymentReceipts(
      [amountless],
      [line("cut", "2036-03-10", 71300, "MP *MERCADO", { line_role: "installment_purchase_total" }), line("bare", "2036-03-10", 5000, "MERPAGO*STREAT BURGER"), line("far", "2036-03-20", 9000, "MP *MERCADOPAGO NT")]
    );
    expect(one.byPurchaseKey.get("cut")?.message_id).toBe("n");
    expect(one.byPurchaseKey.size).toBe(1);

    const two = matchPaymentReceipts([amountless], [line("a", "2036-03-10", 71300, "MP *MERCADOPAGO NT"), line("b", "2036-03-12", 9000, "MP *MERCADOPAGO")]);
    expect(two.byPurchaseKey.size).toBe(0);
    expect(two.unpaired).toEqual({ no_line: 1 });

    // A store-named charge still wins over the prefix rule.
    const named = matchPaymentReceipts([amountless], [line("store", "2036-03-11", 1000, "MP *MERCADO LIBRE"), line("pre", "2036-03-10", 71300, "MP *MERCADOPAGO NT")]);
    expect([...named.byPurchaseKey.keys()]).toEqual(["store"]);
  });

  it("pairs a Ticketplus purchase, which states no amount, with the charge named after it that day", () => {
    const ticketplus: StoredPaymentReceipt = { ...receipt("tp", "2036-12-29 22:07", 0, "ticketplus"), amount: null };
    const { byPurchaseKey } = matchPaymentReceipts(
      [ticketplus],
      [line("other", "2036-12-29", 36000, "SUPERMERCADO UNO"), line("tp-line", "2036-12-29", 36000, "TICKETPLUS WEB")]
    );
    expect(byPurchaseKey.get("tp-line")?.message_id).toBe("tp");
    expect(byPurchaseKey.has("other")).toBe(false);
  });
});

describe("storePaymentProcessorReceipts", () => {
  const ID = "<vitest-ml-split@test>";
  afterEach(() => {
    db.prepare(`DELETE FROM payment_processor_receipts WHERE message_id = ?`).run(ID);
  });
  const payload = (charges: { amount: number; installments: number | null }[]): PaymentProcessorReceiptsPayload => ({
    receipts: [
      {
        message_id: ID,
        sent_at_chile: "2036-04-10 12:00",
        processor: "mercadolibre",
        payee: { name: "A, B", rut: null, email: null },
        amount: 15665,
        currency: "clp",
        paid_at_chile: "2036-04-10 12:00",
        order_ref: null,
        concept: "Producto",
        statement_descriptor: null,
        payment_method: null,
        installments: null,
        charges,
      },
    ],
  });

  it("stores a ride and the subscription flag, and reads them back", () => {
    const base = payload([{ amount: 8865, installments: null }, { amount: 6860, installments: null }]).receipts[0]!;
    storePaymentProcessorReceipts({
      receipts: [
        {
          ...base,
          processor: "uber",
          charges: null,
          subscription: true,
          trip: { from: "Calle Uno 100, Providencia", to: "Calle Dos 200, Maipú", started_at_chile: "2036-04-10 11:30", ended_at_chile: "2036-04-10 12:00", distance_km: 12.5 },
        },
      ],
    });
    expect(loadPaymentProcessorReceipts().find((r) => r.message_id === ID)).toMatchObject({
      subscription: true,
      trip: { from: "Calle Uno 100, Providencia", to: "Calle Dos 200, Maipú", started_at_chile: "2036-04-10 11:30", ended_at_chile: "2036-04-10 12:00", distance_km: 12.5 },
    });
  });

  it("stores a ticket's event and reads it back", () => {
    const base = payload([{ amount: 8865, installments: null }, { amount: 6860, installments: null }]).receipts[0]!;
    const event = { name: "Festival Uno", starts_on: "2036-07-11", starts_at: null, ends_on: "2036-07-13", venue: "Campo Prueba" };
    storePaymentProcessorReceipts({ receipts: [{ ...base, processor: "paylogic", currency: "eur", amount: 24.95, charges: null, event }] });
    expect(loadPaymentProcessorReceipts().find((r) => r.message_id === ID)?.event).toEqual(event);
  });

  it("stores a split payment's charges and refuses a resend that states other charges", () => {
    const charges = [
      { amount: 8865, installments: null },
      { amount: 6860, installments: 3 },
    ];
    expect(storePaymentProcessorReceipts(payload(charges))).toEqual({ received: 1, new_receipts: 1 });
    expect(storePaymentProcessorReceipts(payload(charges)).new_receipts).toBe(0);
    expect(loadPaymentProcessorReceipts().find((r) => r.message_id === ID)?.charges).toEqual(charges);
    expect(() =>
      storePaymentProcessorReceipts(payload([{ amount: 8865, installments: null }, { amount: 6860, installments: null }]))
    ).toThrow(/already stored with other charges/);
  });
});
