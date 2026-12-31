/**
 * Amazon's «Track package» page (`/progress-tracker/package`, docs/deliveries-plan.md D4 step 3),
 * read from its HTML: the page-state JSON the page embeds states the order, shipment, status,
 * arrival promise and tracking id; the carrier is only in the card's heading, «Shipped with
 * <carrier>». Pure: the fetcher (a signed-in browser) hands it the page.
 *
 * - No page-state, or one of another shape, throws: the page changed or is not this page (a sign-in
 *   or bot-check page has none).
 * - An empty tracking id with the state present is «not yet»: no number, no carrier.
 * - A number with no «Shipped with» heading, or one the app cannot store, throws: a number nobody
 *   can place is not kept.
 * - A promise this cannot read (`readAmazonArriving`) gives no date and never costs the number.
 */
import { z } from "zod";
import type { DeliveryDate } from "nw-tracker-contracts";
import { readAmazonArriving } from "./arriving.js";

const pageState = z.object({
  orderId: z.string().regex(/^\d{3}-\d{7}-\d{7}$/),
  shipmentId: z.string().min(1).nullish(),
  packageIndex: z.string().nullish(),
  shortStatus: z.string().min(1),
  promise: z.object({ promiseMessage: z.string().nullish() }).nullish(),
  trackingId: z.string().nullish(),
});

export type AmazonTrackPage = {
  order_ref: string;
  shipment_id: string | null;
  /** Amazon's own status word («IN_TRANSIT»), as read. */
  status: string;
  tracking_ref: string | null;
  carrier_printed: string | null;
  arriving: DeliveryDate | null;
  /** The promise as printed, for a notice when it gave no date. */
  promise_text: string | null;
};

const STATE_RE = /data-a-state="\{&quot;key&quot;:&quot;page-state&quot;\}"[^>]*>(\{.*?\})<\/script>/s;
const CARRIER_RE = /<h3[^>]*>\s*Shipped with ([^<]{1,80}?)\s*<\/h3>/;
const TRACKING_REF = /^[A-Za-z0-9-]{4,40}$/;

export function readAmazonTrackPage(html: string, todayYmd: string): AmazonTrackPage {
  const raw = STATE_RE.exec(html)?.[1];
  if (raw == null) throw new Error("Amazon track page: no page-state (a sign-in or bot-check page, or the layout changed)");
  const parsed = pageState.safeParse(JSON.parse(raw)); // json-ok: the page's own embedded state
  if (!parsed.success) throw new Error(`Amazon track page: page-state has another shape (${parsed.error.issues.map((i) => i.path.join(".")).join(", ")})`);
  const s = parsed.data;
  const number = s.trackingId?.trim() ? s.trackingId.trim() : null;
  let carrier: string | null = null;
  if (number != null) {
    if (!TRACKING_REF.test(number)) throw new Error("Amazon track page: the tracking id is not one the app stores");
    carrier = CARRIER_RE.exec(html)?.[1]?.trim() ?? null;
    if (carrier == null) throw new Error("Amazon track page: a tracking id and no «Shipped with <carrier>» heading");
  }
  const promise = s.promise?.promiseMessage?.trim() || null;
  return {
    order_ref: s.orderId,
    shipment_id: s.shipmentId ?? null,
    status: s.shortStatus,
    tracking_ref: number,
    carrier_printed: carrier,
    arriving: promise == null ? null : readAmazonArriving(promise, todayYmd),
    promise_text: promise,
  };
}
