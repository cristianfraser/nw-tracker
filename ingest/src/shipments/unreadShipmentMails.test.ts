import { describe, expect, it } from "vitest";
import type { ArchivedMail } from "../email/mailFetcher.js";
import { unreadShipmentMailNotices, unreadShipmentMailQuery } from "./unreadShipmentMails.js";

/** Synthetic senders and subjects only. */
const SOURCES = ["orders@shop.example", "dtmail.courier.example"];
const mail = (from: string, sent: string, subject: string, from_name?: string): ArchivedMail => ({
  message_id: `<${from}-${sent}@test>`,
  sent_at_chile: sent,
  from,
  ...(from_name ? { from_name } : {}),
  subject,
  text: "",
});

describe("shipment mails nothing reads", () => {
  it("searches shipping subjects outside Promotions, leaving every source's sender out", () => {
    const q = unreadShipmentMailQuery(SOURCES);
    expect(q).toMatch(/^-category:promotions -from:\(orders@shop\.example OR dtmail\.courier\.example\) subject:\(/);
    expect(q).toContain('"en camino"');
    expect(q).not.toContain("pedido");
  });

  it("reports one notice per sender, newest sender first, leaving out what a source reads", () => {
    const notices = unreadShipmentMailNotices(
      [
        mail("ship@other.example", "2096-03-01 10:00", "Your order has shipped", "Other Shop"),
        mail("ship@other.example", "2096-03-04 09:30", "Your order  is\r\n out for delivery", "Other Shop"),
        mail("envios@tienda.example", "2096-03-05 12:00", "Tu envío está en camino"),
        mail("no-reply@dtmail.courier.example", "2096-03-06 08:00", "Ya entregamos tu pedido"),
        mail("ORDERS@shop.example", "2096-03-06 09:00", "Shipped: 1 item"),
      ],
      SOURCES
    );
    expect(notices).toEqual([
      "shipment mail no source reads: envios@tienda.example, 1 new — latest 2096-03-05 «Tu envío está en camino»",
      "shipment mail no source reads: ship@other.example (Other Shop), 2 new — latest 2096-03-04 «Your order is out for delivery»",
    ]);
  });
});
