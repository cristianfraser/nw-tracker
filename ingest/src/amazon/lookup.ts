/**
 * What Amazon's track page tells the app about a shipment the server listed
 * (`shipments_to_look_up`): its tracking number and the carrier's printed name, as the
 * `purchase.shipments` answer that names the shipment by its ref. Pure: the fetcher reads the page.
 *
 * Only the number and the carrier go back. The page's arrival day is not sent: a shipment with a
 * number is read from its carrier from then on, and Amazon is asked no more.
 */
import type { PurchaseShipmentsPayload } from "nw-tracker-contracts";
import type { AmazonTrackPage } from "./trackPage.js";

export type ListedLookup = { shipment_id: number; shipment_ref: string; order_ref: string };

/** Null while the page states no number yet: nothing to say, asked again later. */
export function lookupAnswer(listed: ListedLookup, page: AmazonTrackPage, sentAtChile: string): PurchaseShipmentsPayload | null {
  if (page.order_ref !== listed.order_ref) throw new Error(`Amazon's page is for order ${page.order_ref}, not the listed ${listed.order_ref}`);
  if (page.tracking_ref == null) return null;
  return {
    store: "amazon",
    source: "store_mail",
    order_ref: page.order_ref,
    order_key: page.order_ref.replace(/[^A-Za-z0-9]/g, ""),
    ordered_on: null,
    sent_at_chile: sentAtChile,
    shipments: [{ shipment_ref: listed.shipment_ref, label: null, date: null, carrier: null, carrier_printed: page.carrier_printed, tracking_ref: page.tracking_ref }],
    status: null,
  };
}

/** `YYYY-MM-DD HH:MM` on the Chile wall clock, as the kinds state a mail's time. */
export function chileWallClock(now: Date): string {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Santiago", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(now);
  const at = (type: string) => parts.find((p) => p.type === type)!.value;
  return `${at("year")}-${at("month")}-${at("day")} ${at("hour")}:${at("minute")}`;
}
