/**
 * 17TRACK (Tracking API v2.2, https://api.17track.net/track/v2.2/): the reader `track17`, which
 * the server lists for a tracking number with no carrier of its own while
 * `SHIPMENT_TRACKING_17TRACK_ENABLED` is on (docs/deliveries-plan.md §2.3, D6).
 *
 * 17TRACK only answers for numbers registered with it, and registering spends its quota (one per
 * number; a new account gets 200 once). So a read asks `gettrackinfo` first and registers only a
 * number 17TRACK says is not registered — with nothing but the number (no e-mail, order, tag or
 * remark) and, when the server maps the mail's printed carrier name to one, 17TRACK's carrier code
 * (`track17_printed_carriers`); without it the carrier is left to 17TRACK's detection, and a guess
 * (`origin` 3) is a notice. A number 17TRACK cannot place throws `CarrierUnidentifiedError`. The
 * carrier goes only with the registration: `gettrackinfo` reads a registered number by itself. Once registered, 17TRACK follows
 * the number itself and `gettrackinfo` reads cost nothing.
 *
 * The key is the account's «Security Key» in the Keychain (service `nw-tracker-17track`, account
 * `api`). Only the status, the stage (from 17TRACK's sub-status), the carrier's own estimated
 * arrival («Official»; 17TRACK's modelled estimate is not a date anyone stated, so it is no
 * reading), the latest event's time and city, and the delivered day leave this module: street
 * addresses, recipients and event texts are dropped here. Any answer of a shape this module does not
 * know throws, so a change on 17TRACK's side fails the step instead of guessing.
 */
import { readKeychainSecret } from "../keychain.js";
import { CarrierUnidentifiedError, type CarrierRead } from "./carrierRead.js";

const BASE = "https://api.17track.net/track/v2.2";
export const TRACK17_KEYCHAIN_SERVICE = "nw-tracker-17track";
export const TRACK17_KEYCHAIN_ACCOUNT = "api";

/** 17TRACK's error codes this reader acts on. */
const ALREADY_REGISTERED = -18019901;
const NOT_REGISTERED = -18019902;
const CARRIER_NOT_DETECTED = -18019903;

/** 17TRACK's main statuses → the app's states. */
const STATUS: Readonly<Record<string, CarrierRead["status"]>> = {
  // Registered, nothing from the carrier yet: the goods are still expected (never demotes a
  // shipment already in transit: the server moves states only forward).
  NotFound: "expected",
  InfoReceived: "expected",
  InTransit: "in_transit",
  AvailableForPickup: "in_transit",
  OutForDelivery: "in_transit",
  // An attempt that missed: the carrier tries again.
  DeliveryFailure: "in_transit",
  Delivered: "delivered",
  Exception: "exception",
  // No news from the carrier for a long time: not delivered, not on its way as far as anyone says.
  Expired: "exception",
};

/**
 * 17TRACK's sub-statuses → where the goods stand. A sub-status not listed falls back to its main
 * status (the part before «_»); NotFound and Expired name no stage.
 */
const STAGE_OF_SUB_STATUS: Readonly<Record<string, CarrierRead["stage"]>> = {
  InTransit_CustomsRequiringInformation: "held",
};
const STAGE_OF_STATUS: Readonly<Record<string, CarrierRead["stage"]>> = {
  InfoReceived: "label_created",
  InTransit: "in_transit",
  AvailableForPickup: "available_for_pickup",
  OutForDelivery: "out_for_delivery",
  DeliveryFailure: "delivery_failed",
  Delivered: "delivered",
  Exception: "held",
};

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);

function fail(trackingRef: string, what: string): never {
  throw new Error(`track17 ${trackingRef}: ${what}`);
}

/** «2026-12-15T…» or «2026-12-15» → the day as written (the time is the carrier's local time). */
function dayOf(trackingRef: string, value: unknown, what: string): string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}/.test(value)) fail(trackingRef, `${what} is not a date: ${JSON.stringify(value)}`);
  return value.slice(0, 10);
}

type Answer = { accepted: Record<string, unknown>[]; rejected: { number: string; code: number; message: string }[] };

/** The envelope every endpoint answers with: `{code: 0, data: {accepted, rejected}}`. */
function answerOf(trackingRef: string, endpoint: string, body: unknown): Answer {
  if (!isObject(body) || typeof body.code !== "number") fail(trackingRef, `${endpoint}: answer without a code`);
  if (!isObject(body.data)) fail(trackingRef, `${endpoint}: answer without data (code ${body.code})`);
  const errors = body.data.errors;
  if (Array.isArray(errors) && errors.length > 0) fail(trackingRef, `${endpoint}: ${JSON.stringify(errors).slice(0, 300)}`);
  if (body.code !== 0) fail(trackingRef, `${endpoint}: code ${body.code}`);
  const accepted = body.data.accepted;
  const rejected = body.data.rejected;
  if (!Array.isArray(accepted) || !Array.isArray(rejected)) fail(trackingRef, `${endpoint}: answer without accepted / rejected`);
  return {
    accepted: accepted.filter(isObject),
    rejected: rejected.map((r) => {
      if (!isObject(r) || !isObject(r.error) || typeof r.error.code !== "number") fail(trackingRef, `${endpoint}: a rejection without an error code`);
      return { number: String(r.number), code: r.error.code, message: String(r.error.message ?? "") };
    }),
  };
}

/** The day the carrier delivered: its «Delivered» event's local time, else the milestone's. */
function deliveredDay(trackingRef: string, info: Record<string, unknown>): string {
  const times: string[] = [];
  const tracking = info.tracking;
  if (isObject(tracking) && Array.isArray(tracking.providers)) {
    for (const p of tracking.providers) {
      if (!isObject(p) || !Array.isArray(p.events)) continue;
      for (const e of p.events) {
        if (isObject(e) && (e.sub_status === "Delivered_Other" || e.stage === "Delivered") && typeof e.time_iso === "string") times.push(e.time_iso);
      }
    }
  }
  if (times.length === 0 && Array.isArray(info.milestone)) {
    for (const m of info.milestone) if (isObject(m) && m.key_stage === "Delivered" && typeof m.time_iso === "string") times.push(m.time_iso);
  }
  if (times.length === 0) fail(trackingRef, "delivered, but no event states when");
  // The latest of them, by the instant when it parses, as written otherwise.
  times.sort((a, b) => (Date.parse(a) || 0) - (Date.parse(b) || 0) || a.localeCompare(b));
  return dayOf(trackingRef, times[times.length - 1], "the delivered event's time");
}

/**
 * The latest event: its time (`time_iso`, the carrier's local time with its offset; else `time_utc`)
 * and the city (`address.city`, else the free-text `location` up to its first comma). Absent → null;
 * present but without a time this module reads → throws.
 */
function lastEventOf(trackingRef: string, info: Record<string, unknown>): CarrierRead["last_event"] {
  const e = info.latest_event;
  if (e == null) return null;
  if (!isObject(e)) fail(trackingRef, "latest_event is not an object");
  const at = [e.time_iso, e.time_utc].find((t): t is string => typeof t === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(t));
  if (at == null || Number.isNaN(Date.parse(at))) fail(trackingRef, `latest_event has no time with an offset: ${JSON.stringify({ time_iso: e.time_iso, time_utc: e.time_utc })}`);
  const city = isObject(e.address) && typeof e.address.city === "string" ? e.address.city.trim() : "";
  const located = typeof e.location === "string" ? (e.location.split(",")[0] ?? "").trim() : "";
  const place = (city || located).slice(0, 80);
  // A seconds-less time («…T02:30-03:00») is valid ISO; the contract wants seconds.
  const normalized = /T\d{2}:\d{2}(Z|[+-])/.test(at) ? at.replace(/(T\d{2}:\d{2})/, "$1:00") : at;
  return { at: normalized, place: place.length > 0 ? place : null };
}

/** One `gettrackinfo` entry → the read. Throws on any shape it does not know. */
export function parseTrack17TrackInfo(trackingRef: string, entry: Record<string, unknown>): Omit<CarrierRead, "read_at"> {
  const info = entry.track_info;
  if (!isObject(info)) fail(trackingRef, "an entry without track_info");
  const latest = info.latest_status;
  if (!isObject(latest) || typeof latest.status !== "string") fail(trackingRef, "track_info without latest_status.status");
  const status = STATUS[latest.status] ?? "unknown";
  const statusCode = typeof latest.sub_status === "string" && latest.sub_status.length > 0 ? latest.sub_status : latest.status;
  let eta: CarrierRead["eta"] = null;
  const metrics = info.time_metrics;
  if (metrics != null && !isObject(metrics)) fail(trackingRef, "time_metrics is not an object");
  const estimate = isObject(metrics) ? metrics.estimated_delivery_date : null;
  if (estimate != null) {
    if (!isObject(estimate)) fail(trackingRef, "estimated_delivery_date is not an object");
    if (estimate.source === "Official" && (estimate.from != null || estimate.to != null)) {
      const from = dayOf(trackingRef, estimate.from ?? estimate.to, "estimated_delivery_date.from");
      const to = dayOf(trackingRef, estimate.to ?? estimate.from, "estimated_delivery_date.to");
      if (to < from) fail(trackingRef, `estimated delivery ends (${to}) before it starts (${from})`);
      eta = { from, to };
    }
  }
  const subStatus = typeof latest.sub_status === "string" ? latest.sub_status : "";
  return {
    status,
    status_code: statusCode.slice(0, 60),
    stage: STAGE_OF_SUB_STATUS[subStatus] ?? STAGE_OF_STATUS[latest.status] ?? null,
    last_event: lastEventOf(trackingRef, info),
    eta,
    delivered_on: status === "delivered" ? deliveredDay(trackingRef, info) : null,
  };
}

let cachedKey: string | null = null;
function apiKey(): string {
  cachedKey ??= readKeychainSecret(TRACK17_KEYCHAIN_SERVICE, TRACK17_KEYCHAIN_ACCOUNT);
  return cachedKey;
}

async function call(trackingRef: string, endpoint: string, body: unknown, key: string, fetchFn: typeof fetch): Promise<Answer> {
  const res = await fetchFn(`${BASE}/${endpoint}`, {
    method: "POST",
    headers: { "17token": key, "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  if (res.status === 401) fail(trackingRef, `${endpoint}: HTTP 401 — the key in Keychain «${TRACK17_KEYCHAIN_SERVICE}» is refused`);
  if (!res.ok) fail(trackingRef, `${endpoint}: HTTP ${res.status}`);
  return answerOf(trackingRef, endpoint, await res.json());
}

/** The one accepted entry for the number, or its rejection. */
function entryFor(trackingRef: string, endpoint: string, a: Answer): { entry?: Record<string, unknown>; rejection?: Answer["rejected"][number] } {
  const entries = a.accepted.filter((e) => e.number === trackingRef);
  const rejections = a.rejected.filter((r) => r.number === trackingRef);
  if (entries.length + rejections.length !== 1) fail(trackingRef, `${endpoint}: ${entries.length} entries and ${rejections.length} rejections for the number`);
  return { entry: entries[0], rejection: rejections[0] };
}

/** Reads one number from 17TRACK, registering it first when 17TRACK does not know it. */
export async function readTrack17(
  trackingRef: string,
  opts: { carrier?: number | null; fetchFn?: typeof fetch; key?: string } = {}
): Promise<CarrierRead> {
  const fetchFn = opts.fetchFn ?? fetch;
  const key = opts.key ?? apiKey();
  const readAt = new Date().toISOString();
  const ask = async () => entryFor(trackingRef, "gettrackinfo", await call(trackingRef, "gettrackinfo", [{ number: trackingRef }], key, fetchFn));
  let got = await ask();
  let notice: string | undefined;
  if (got.rejection) {
    if (got.rejection.code !== NOT_REGISTERED) fail(trackingRef, `gettrackinfo: ${got.rejection.code} ${got.rejection.message}`);
    const reg = entryFor(trackingRef, "register", await call(trackingRef, "register", [{ number: trackingRef, ...(opts.carrier != null ? { carrier: opts.carrier } : {}) }], key, fetchFn));
    if (reg.rejection) {
      if (reg.rejection.code === CARRIER_NOT_DETECTED && opts.carrier == null) {
        throw new CarrierUnidentifiedError(`track17 ${trackingRef}: 17TRACK cannot tell the carrier of this number`);
      }
      if (reg.rejection.code !== ALREADY_REGISTERED) fail(trackingRef, `register: ${reg.rejection.code} ${reg.rejection.message}`);
    } else if (reg.entry?.origin === 3) {
      notice = `track17: 17TRACK guessed the carrier of ${trackingRef} (carrier ${String(reg.entry.carrier)}); set it by hand if the reads look wrong`;
    }
    got = await ask();
    if (got.rejection) fail(trackingRef, `gettrackinfo after register: ${got.rejection.code} ${got.rejection.message}`);
  }
  return { ...parseTrack17TrackInfo(trackingRef, got.entry!), read_at: readAt, ...(notice ? { notice } : {}) };
}
