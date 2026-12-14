/**
 * DHL Supply Chain Chile (Apple Store Chile's carrier), read through the public JSON its tracking
 * page reads (docs/deliveries-plan.md §1.3): `GET mysctrackandtrace.dhl.com/cv/orders/v2/pub` with
 * the reference number, no cookie, no key. Not a published API: an answer of another shape, more
 * or fewer than one order throws, so a change on DHL's side fails the step instead of guessing. DHL
 * publishes no list of its status codes: a code not listed here reads as `unknown` (the state is not
 * guessed — the shipment keeps the one it has) while its estimated arrival is still read, and the
 * step names the code as a notice so it can be mapped.
 *
 * Only what the calendar needs leaves this module: the status and stage (mapped), the carrier's
 * code, the instant of the order's current status (its latest event; DHL names no city), the
 * estimated arrival as a Chile day (the instant moved by its own stated offset) and, when
 * delivered, the day it was. Names, the address, the business-partner id and every event's text
 * are dropped here, never sent to the server or written to disk.
 */
import type { CarrierRead } from "./carrierRead.js";

const ENDPOINT = "https://mysctrackandtrace.dhl.com/cv/orders/v2/pub";

/** DHL's order status codes → where the goods stand (`SHIPMENT_STAGES`); a code not listed names none. */
const STAGE: Readonly<Record<string, CarrierRead["stage"]>> = {
  CREATED: "label_created",
  PLANNED: "label_created",
  IN_TRANSIT: "in_transit",
  DELIVERY_FAILED: "delivery_failed",
  DELIVERED: "delivered",
};

/** DHL's order status codes → the app's four states. */
const STATUS: Readonly<Record<string, CarrierRead["status"]>> = {
  CREATED: "expected",
  PLANNED: "expected",
  IN_TRANSIT: "in_transit",
  // An attempt that did not reach the door: DHL tries again (seen 2026-12-01: «Delivery Failed»
  // then «Delivered» three hours later), so the goods are still on their way. Not a cancellation.
  DELIVERY_FAILED: "in_transit",
  DELIVERED: "delivered",
};

export function dhlSupplyChainClUrl(trackingRef: string): string {
  const q = new URLSearchParams({
    country: "CL",
    lang: "ES",
    query: trackingRef,
    period: "",
    maxsize: "1000",
    use_global_fallback: "true",
    business_partner_id: "",
    page: "1",
    pageSize: "20",
    pagesCount: "1",
    sortBy: "",
    sortTrend: "",
  });
  return `${ENDPOINT}?${q.toString()}`;
}

function fail(trackingRef: string, what: string): never {
  throw new Error(`dhl_supply_chain_cl ${trackingRef}: ${what}`);
}

/** An ISO instant moved by a «±HH:MM» offset → the local calendar day. */
function localDay(trackingRef: string, instant: unknown, offset: unknown, what: string): string {
  if (typeof instant !== "string" || Number.isNaN(Date.parse(instant))) fail(trackingRef, `${what} is not an instant: ${JSON.stringify(instant)}`);
  const m = typeof offset === "string" ? /^([+-])(\d{2}):(\d{2})$/.exec(offset) : null;
  if (!m || Number(m[2]) > 23 || Number(m[3]) > 59) fail(trackingRef, `${what} has no «±HH:MM» offset: ${JSON.stringify(offset)}`);
  const minutes = (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3]));
  const shifted = new Date(Date.parse(instant) + minutes * 60_000);
  // Past the Date range (or past year 9999) there is no four-digit calendar day.
  const day = Number.isNaN(shifted.getTime()) ? "" : shifted.toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) fail(trackingRef, `${what} is out of range: ${JSON.stringify(instant)} with offset ${offset}`);
  return day;
}

/** An instant without its offset plus DHL's «±HH:MM» → the same instant as ISO UTC. */
function instantWithOffset(trackingRef: string, instant: unknown, offset: unknown): string {
  if (typeof instant !== "string" || Number.isNaN(Date.parse(instant))) fail(trackingRef, `order_status_date is not an instant: ${JSON.stringify(instant)}`);
  if (typeof offset !== "string" || !/^[+-]\d{2}:\d{2}$/.test(offset)) fail(trackingRef, `order_status_date has no «±HH:MM» offset: ${JSON.stringify(offset)}`);
  return new Date(Date.parse(instant)).toISOString();
}

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);

/** One answer of the endpoint → the read. Throws on any shape it does not know. */
export function parseDhlSupplyChainClAnswer(trackingRef: string, body: unknown): Omit<CarrierRead, "read_at"> {
  if (!isObject(body) || !Array.isArray(body.orders)) fail(trackingRef, "answer without an orders list");
  if (body.orders.length === 0) fail(trackingRef, "no order found for this number");
  if (body.orders.length > 1) fail(trackingRef, `${body.orders.length} orders found for this number`);
  const order = body.orders[0];
  if (!isObject(order)) fail(trackingRef, "order is not an object");
  const code = order.status_code;
  if (typeof code !== "string" || code.length === 0) fail(trackingRef, "order without a status_code");
  const status: CarrierRead["status"] = STATUS[code] ?? "unknown";
  const eta =
    order.estimated_time_of_arrival == null
      ? null
      : localDay(trackingRef, order.estimated_time_of_arrival, order.estimated_time_of_arrival_tz, "estimated_time_of_arrival");
  const deliveredOn =
    status === "delivered" ? localDay(trackingRef, order.order_status_date, order.order_status_date_tz, "order_status_date") : null;
  return {
    status,
    status_code: code,
    stage: STAGE[code] ?? null,
    last_event: order.order_status_date == null ? null : { at: instantWithOffset(trackingRef, order.order_status_date, order.order_status_date_tz), place: null },
    eta: eta == null ? null : { from: eta, to: eta },
    delivered_on: deliveredOn,
  };
}

/** Reads one number from DHL (one request, 30 s at most). */
export async function readDhlSupplyChainCl(trackingRef: string, fetchFn: typeof fetch = fetch): Promise<CarrierRead> {
  const readAt = new Date().toISOString();
  const res = await fetchFn(dhlSupplyChainClUrl(trackingRef), {
    headers: { Accept: "application/json", "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)" },
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) fail(trackingRef, `HTTP ${res.status}`);
  const type = res.headers.get("content-type") ?? "";
  if (!/application\/json/i.test(type)) fail(trackingRef, `answer is ${type || "untyped"}, not JSON`);
  return { ...parseDhlSupplyChainClAnswer(trackingRef, await res.json()), read_at: readAt };
}
