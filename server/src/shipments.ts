/**
 * Goods bought online on their way (docs/deliveries-plan.md, migrations 405 and 423): orders, their
 * shipments, and every delivery date anyone stated (`shipment_date_readings`, never overwritten).
 * Stores and carriers are rows (`purchase_stores`, `shipment_carriers`), which name them; an order's
 * day is null until a mail states it.
 * Never money — nothing here reaches a flow, balance or valuation; the calendar lists every open one
 * until it is closed, dated or not (`listOpenShipments`, its one reader). One whose last stated day is a
 * tracking window behind today has an **unknown outcome**: nobody will say it arrived, so it is kept and not
 * listed (`outcomeUnknown`), whether the app followed it or a first import filed it years later.
 *
 * - **Store and courier mails** (`purchase.shipments`, `applyPurchaseShipments`): a store mail
 *   creates its order and shipments; a courier mail speaks of an order already on file (`retry`
 *   until the store's mail is in). A stated date is a reading; «shipped» moves a shipment in
 *   transit, «delivered» / «cancelled» close it (a closed shipment never reopens). Mails come in any order: the
 *   earliest day stated for an arrival stands, and an arrival over a cancelling mail.
 * - **Carrier reads** (`shipment.tracking`, `applyShipmentTracking`): the shipments a reader should
 *   read come from `shipmentsToTrack` (hourly while in transit or due within two days, daily once
 *   two days past its latest date or when not due soon, until it closes or its tracking window passes); an estimated arrival that differs from the carrier's own
 *   previous one is a reading (so a date set by hand stands until the carrier changes its date), a
 *   delivered status closes it, a status the reader does not map changes no state.
 * - **By hand** (`routes/shipments.ts`): a date (a `hand` reading), delivered, cancelled, carrier
 *   and number, tracking off.
 * - **17TRACK** (`SHIPMENT_TRACKING_17TRACK_ENABLED`): a tracking number with no carrier of its own
 *   is listed for the reader `track17` (`trackingReaderOf`), which asks 17TRACK; the shipment's
 *   carrier stays null (17TRACK reads it, it is not its carrier). When the mail's printed carrier
 *   name has a 17TRACK carrier code on file (`track17_printed_carriers`, `track17CarrierOf`), the
 *   listing carries it and the reader registers the number under it instead of 17TRACK's guess.
 * - **Which carrier?** A shipment with a tracking number and no reader (no carrier, 17TRACK off, or
 *   17TRACK could not tell the carrier) raises one notification (key `shipment-carrier:<id>`),
 *   resolved once a carrier is set, tracking is turned off, the shipment closes or 17TRACK reads it.
 *   A printed name with a 17TRACK code on file is a known carrier and is never asked about, with
 *   17TRACK on or off.
 * - **Tracking window** (`TRACKING_WINDOW_DAYS`): an open shipment with no news for longer than that
 *   is marked with the day the window ended (`tracking_window_passed_on`): not read and not asked about.
 *   News is a mail about it, a carrier event, or a carrier or number set by hand; newer news unmarks
 *   it. A row with no dated news is in the window.
 *
 * The shown date is the latest reading by `read_at`, whatever its source; a hand reading wins
 * until a later reading arrives.
 */
import {
  addDaysIso,
  collapseSpaces,
  foldAccents,
  type CarrierSlug,
  type TrackingReader,
  type PurchaseShipmentsApplyDetails,
  type PurchaseShipmentsPayload,
  type PurchaseStore,
  type ShipmentStage,
  type ShipmentTrackingApplyDetails,
  type ShipmentTrackingPayload,
  type ShipmentsToLookUpResult,
  type ShipmentsToTrackResult,
} from "nw-tracker-contracts";
import type { ShipmentCarriersDto, ShipmentTrackingDto } from "nw-tracker-contracts/dto";
import { insertAppMessage, resolveAppMessages } from "./appMessages.js";
import { chileCalendarAddDays, chileCalendarTodayYmd, chileWallClockAt, chileWallTimeToInstant } from "./chileDate.js";
import { db } from "./db.js";
import { IngestConflict } from "./ingestReceiver.js";
import { InputError } from "./inputError.js";
import { serverConfig } from "./config.js";

export type ShipmentState = "expected" | "in_transit" | "delivered" | "cancelled";
type ReadingSource = "store_mail" | "courier_mail" | "carrier" | "hand";
type Precision = "day" | "range" | "weekday";

type ShipmentRow = {
  id: number;
  order_id: number;
  shipment_ref: string;
  label: string;
  carrier: CarrierSlug | null;
  carrier_printed: string | null;
  tracking_ref: string | null;
  tracking_enabled: 0 | 1;
  state: ShipmentState;
  delivered_on: string | null;
  tracked_at: string | null;
  carrier_asked_at: string | null;
  carrier_stage: ShipmentStage | null;
  last_event_at: string | null;
  last_event_place: string | null;
  last_news_on: string | null;
  tracking_window_passed_on: string | null;
  created_at: string;
};

type ReadingRow = { source: ReadingSource; read_at: string; date_from: string; date_to: string; precision: Precision };

/** An open shipment two days past its date reads `unconfirmed` (muted) until it is closed. */
const UNCONFIRMED_AFTER_DAYS = 2;
/** A carrier whose latest event is this many Chile days old or more has gone quiet (`stale`, amber). */
const STALE_AFTER_DAYS = 4;
/**
 * Read at most hourly (a little under, for the :30 slot's drift) while in transit or due soon, daily
 * once it is unconfirmed or not due soon; stopped only when it closes or its tracking window passes.
 */
const HOURLY_MS = 55 * 60 * 1000;
const DAILY_MS = 23 * 60 * 60 * 1000;
/** How often a store's page is asked for a number: each ask is a sign-in. */
const LOOK_UP_EVERY_MS = 2 * 60 * 60 * 1000;
const DUE_SOON_DAYS = 2;
/**
 * How long after its last news a number is still worth asking about: DHL's developer support says
 * most tracking numbers are purged about 90 days after delivery or after a long gap since the last
 * event, so an older number answers «not found» for good, and a question about its carrier has no
 * useful answer.
 * support-developer.dhl.com/support/solutions/articles/47001248667
 */
export const TRACKING_WINDOW_DAYS = 90;

export function shipmentCarrierConditionKey(shipmentId: number): string {
  return `shipment-carrier:${shipmentId}`;
}
export const SHIPMENT_CARRIER_TITLE = "Which carrier is this?";

const isOpen = (s: { state: ShipmentState }) => s.state === "expected" || s.state === "in_transit";

/**
 * A shipment label as compared between a store's mails: accents, case, punctuation, dashes and a
 * printed quantity («Cant. 1», «x 2», «Cantidad: 1») set aside, spaces collapsed. Apple's processing
 * and shipping mails print the same item in different blocks; the words must still be the same.
 */
export function shipmentLabelKey(label: string): string {
  return foldAccents(label)
    .toLowerCase()
    .replace(/\b(?:cant\.?|cantidad:?|qty:?)\s*\d+\b/g, " ")
    .replace(/\bx\s*\d+\b/g, " ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function loadShipment(id: number): ShipmentRow | undefined {
  return db.prepare(`SELECT * FROM shipments WHERE id = ?`).get(id) as ShipmentRow | undefined;
}

function shipmentsOfOrder(orderId: number): ShipmentRow[] {
  return db.prepare(`SELECT * FROM shipments WHERE order_id = ? ORDER BY id`).all(orderId) as ShipmentRow[];
}

function latestReading(shipmentId: number): ReadingRow | undefined {
  return db
    .prepare(
      `SELECT source, read_at, date_from, date_to, precision FROM shipment_date_readings
       WHERE shipment_id = ? ORDER BY read_at DESC, id DESC LIMIT 1`
    )
    .get(shipmentId) as ReadingRow | undefined;
}

/** The latest reading the carrier itself gave, whatever came after it. */
function latestCarrierReading(shipmentId: number): ReadingRow | undefined {
  return db
    .prepare(
      `SELECT source, read_at, date_from, date_to, precision FROM shipment_date_readings
       WHERE shipment_id = ? AND source = 'carrier' ORDER BY read_at DESC, id DESC LIMIT 1`
    )
    .get(shipmentId) as ReadingRow | undefined;
}

/** Records a reading once per (shipment, source, ref); true when it was new. */
function addReading(
  shipmentId: number,
  r: { source: ReadingSource; source_ref: string; read_at: string; from: string; to: string; precision: Precision; status_code?: string | null }
): boolean {
  return (
    db
      .prepare(
        `INSERT OR IGNORE INTO shipment_date_readings (shipment_id, source, source_ref, read_at, date_from, date_to, precision, status_code)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(shipmentId, r.source, r.source_ref, new Date(r.read_at).toISOString(), r.from, r.to, r.precision, r.status_code ?? null)
      .changes > 0
  );
}

function setInTransit(id: number): void {
  db.prepare(`UPDATE shipments SET state = 'in_transit' WHERE id = ? AND state = 'expected'`).run(id);
}

/**
 * Closes an open shipment. One a mail or the carrier closed takes an earlier day of arrival, and an
 * arrival over a mail's cancellation, so what is on file is the same whichever was read first; one a
 * person closed stays as they left it.
 */
function close(id: number, state: "delivered" | "cancelled", by: "mail" | "carrier" | "hand", deliveredOn: string | null): void {
  if (state === "delivered") {
    db.prepare(
      `UPDATE shipments SET state = 'delivered', delivered_on = ?, closed_by = ?
       WHERE id = ? AND ((state = 'delivered' AND closed_by <> 'hand' AND delivered_on > ?) OR (state = 'cancelled' AND closed_by = 'mail'))`
    ).run(deliveredOn, by, id, deliveredOn);
  }
  db.prepare(
    `UPDATE shipments SET state = ?, delivered_on = ?, closed_by = ?, closed_at = datetime('now')
     WHERE id = ? AND state IN ('expected', 'in_transit')`
  ).run(state, state === "delivered" ? deliveredOn : null, by, id);
}

/** A printed carrier name as `track17_printed_carriers` keys it: accents folded, spaces collapsed, lowercase. */
export function printedCarrierKey(printed: string): string {
  return collapseSpaces(foldAccents(printed)).toLowerCase();
}

/**
 * The public page a person opens to track a number: its carrier's own (DHL Supply Chain Chile's is
 * where Apple's «trackshipment» link lands; 17TRACK does not know those numbers), else 17TRACK's,
 * with `fc` naming the carrier when the printed name maps to a 17TRACK code (else it detects it).
 */
export function trackingPage(
  s: Pick<ShipmentRow, "carrier" | "carrier_printed"> & { tracking_ref: string }
): { site: TrackingReader; url: string } {
  if (s.carrier === "dhl_supply_chain_cl") {
    const q = new URLSearchParams({ c: "CL", lang: "ES", num: s.tracking_ref });
    return { site: s.carrier, url: `https://mysctrackandtrace.dhl.com/cview/search?${q.toString()}` };
  }
  const hash = new URLSearchParams({ nums: s.tracking_ref });
  const fc = track17CarrierOf(s);
  if (fc != null) hash.set("fc", String(fc));
  return { site: "track17", url: `https://t.17track.net/en#${hash.toString()}` };
}

/** The 17TRACK carrier code the shipment's printed carrier name maps to, if any. */
function track17CarrierOf(s: Pick<ShipmentRow, "carrier_printed">): number | null {
  if (s.carrier_printed == null) return null;
  const row = db
    .prepare(`SELECT track17_carrier FROM track17_printed_carriers WHERE printed_key = ?`)
    .get(printedCarrierKey(s.carrier_printed)) as { track17_carrier: number } | undefined;
  return row?.track17_carrier ?? null;
}

/** What reads a shipment's number: its carrier's reader, else 17TRACK while it is turned on. */
function trackingReaderOf(s: Pick<ShipmentRow, "carrier">): TrackingReader | null {
  if (s.carrier != null) return s.carrier;
  return serverConfig().shipmentTracking17Track ? "track17" : null;
}

/** Whether a shipment can have an open «which carrier?» question at all. */
function carrierQuestionApplies(s: ShipmentRow): boolean {
  return (
    isOpen(s) &&
    s.tracking_ref != null &&
    s.carrier == null &&
    s.tracking_enabled === 1 &&
    s.tracking_window_passed_on == null &&
    track17CarrierOf(s) == null
  );
}

/** The day of a shipment's latest news: a mail, a carrier event, a carrier or number set by hand. */
function latestNewsDay(s: Pick<ShipmentRow, "last_news_on" | "last_event_at">): string | undefined {
  const eventDay = s.last_event_at == null ? null : chileWallClockAt(new Date(s.last_event_at)).ymd;
  return [s.last_news_on, eventDay].filter((d): d is string => d != null).sort().at(-1);
}

/** The first day past the tracking window of its latest news, once `today` reached it; else null. */
function trackingWindowPassedOn(s: Pick<ShipmentRow, "last_news_on" | "last_event_at">, today: string): string | null {
  const news = latestNewsDay(s);
  const passed = news == null ? null : addDaysIso(news, TRACKING_WINDOW_DAYS + 1);
  return passed != null && passed <= today ? passed : null;
}

/**
 * Whether nobody will say any more what became of an open shipment: its latest news and the last day anyone promised it
 * for both ended a tracking window before `today`. Read from stated days alone, never from when the app filed it, so the
 * same mails read the same whenever the app was installed, and newer news, whenever it comes, lists it again. One nobody
 * dated is not judged. The window is {@link TRACKING_WINDOW_DAYS}, not the shorter `LATE_DOCUMENT_RECENT_DAYS`: a carrier
 * can still answer about it until then.
 */
function outcomeUnknown(s: Pick<ShipmentRow, "last_news_on" | "last_event_at">, promisedTo: string | null, today: string): boolean {
  const last = [latestNewsDay(s), promisedTo].filter((d): d is string => d != null).sort().at(-1);
  return last != null && addDaysIso(last, TRACKING_WINDOW_DAYS) < today;
}

/** Why nothing reads an open shipment's number although it is to be tracked; null when something does, or there is nothing to read. */
function unreadReason(
  s: Pick<ShipmentRow, "carrier" | "tracking_ref" | "tracking_enabled" | "last_news_on" | "last_event_at">,
  today: string
): ShipmentTrackingDto["unread"] {
  if (s.tracking_ref == null || s.tracking_enabled !== 1) return null;
  if (trackingWindowPassedOn(s, today) != null) return "window_passed";
  return trackingReaderOf(s) == null ? "track17_off" : null;
}

/**
 * Marks or unmarks an open shipment as past its tracking window on `today` (writes only on a
 * change), and resolves a carrier question that no longer applies.
 */
function syncTrackingWindow(id: number, today: string): void {
  const s = loadShipment(id);
  if (!s) throw new Error(`no shipment ${id}`);
  const passed = isOpen(s) ? trackingWindowPassedOn(s, today) : null;
  if (passed !== s.tracking_window_passed_on) {
    // `carrier_asked_at` is cleared so a shipment that comes back into the window is asked again.
    db.prepare(`UPDATE shipments SET tracking_window_passed_on = ?, carrier_asked_at = NULL WHERE id = ?`).run(passed, id);
  }
  if (!carrierQuestionApplies({ ...s, tracking_window_passed_on: passed })) {
    resolveAppMessages(shipmentCarrierConditionKey(id));
  }
}

/**
 * Asks once which carrier a number belongs to (open, a number, no carrier, tracking on) when
 * nothing reads it — 17TRACK off, or 17TRACK could not tell the carrier (`unidentified`) — and
 * resolves the question once none of that holds. While 17TRACK reads the number an open question
 * stays as it is until a read of 17TRACK's resolves it.
 */
function syncCarrierQuestion(id: number, opts: { unidentified?: boolean } = {}): void {
  const s = loadShipment(id);
  if (!s) return;
  if (!carrierQuestionApplies(s)) {
    resolveAppMessages(shipmentCarrierConditionKey(id));
    return;
  }
  if (trackingReaderOf(s) != null && !opts.unidentified) return;
  if (s.carrier_asked_at != null) return;
  const store = db
    .prepare(`SELECT st.name FROM purchase_orders o JOIN purchase_stores st ON st.slug = o.store WHERE o.id = ?`)
    .get(s.order_id) as { name: string };
  const carriers = db.prepare(`SELECT slug, name FROM shipment_carriers ORDER BY slug`).all() as { slug: CarrierSlug; name: string }[];
  const printed =
    (s.carrier_printed ? ` The mail names «${s.carrier_printed}».` : "") + (opts.unidentified
      ? " 17TRACK could not tell the carrier either" +
        (s.carrier_printed ? ` (a migration mapping «${printedCarrierKey(s.carrier_printed)}» to its 17TRACK carrier code in track17_printed_carriers lets it read the number)` : "") +
        "."
      : "");
  insertAppMessage(
    "notification",
    SHIPMENT_CARRIER_TITLE,
    `${store.name} · ${s.label}: a tracking number with no carrier the app reads.${printed} ` +
      `Carriers the app reads: ${carriers.map((c) => `${c.name} (${c.slug})`).join(", ")}. ` +
      `Set it with POST /api/shipments/${id}/tracking, set the date yourself (POST /api/shipments/${id}/date), ` +
      `or stop tracking it (tracking_enabled: false).`,
    { conditionKey: shipmentCarrierConditionKey(id) }
  );
  db.prepare(`UPDATE shipments SET carrier_asked_at = datetime('now') WHERE id = ?`).run(id);
}

// ─── Mails ───────────────────────────────────────────────────────────────────

type OrderRow = { id: number; order_ref: string; ordered_on: string | null };

/**
 * The shipment a mail names among its order's: by «Envío» ref; else by tracking number (one
 * shipment holds it); else by label — the one shipment with that label, or the order's only
 * shipment — leaving out shipments holding another tracking number, which are other packages.
 * Undefined when the mail names a shipment not on file; throws when it could be several, or when
 * a numbered shipment carries another tracking number than the one on file.
 */
function shipmentNamedBy(
  ps: PurchaseShipmentsPayload["shipments"][number],
  existing: ShipmentRow[],
  order: { id: number; key: string }
): ShipmentRow | undefined {
  const conflict = (message: string, at: string, fields: string[]): never => {
    throw new IngestConflict(message, [{ at, fields, message }]);
  };
  if (ps.shipment_ref != null) {
    const s = existing.find((x) => x.shipment_ref === ps.shipment_ref);
    if (s && ps.tracking_ref != null && s.tracking_ref != null && s.tracking_ref !== ps.tracking_ref) {
      conflict(
        `order ${order.key}: shipment ${ps.shipment_ref} holds tracking number ${s.tracking_ref}; the mail states ${ps.tracking_ref}`,
        `shipments:${s.id}`,
        ["tracking_ref"]
      );
    }
    return s;
  }
  if (ps.tracking_ref != null) {
    const byNumber = existing.filter((x) => x.tracking_ref === ps.tracking_ref);
    if (byNumber.length > 1) {
      conflict(`order ${order.key}: ${byNumber.length} shipments hold tracking number ${ps.tracking_ref}`, `shipments:${order.id}|${ps.tracking_ref}`, ["tracking_ref"]);
    }
    if (byNumber.length === 1) return byNumber[0];
  }
  // A shipment holding another number is another package: never this one.
  const candidates = ps.tracking_ref == null ? existing : existing.filter((x) => x.tracking_ref == null);
  const key = ps.label == null ? null : shipmentLabelKey(ps.label);
  const byLabel = key == null ? [] : candidates.filter((x) => shipmentLabelKey(x.label) === key);
  const s = byLabel.length === 1 ? byLabel[0] : byLabel.length === 0 && existing.length === 1 && candidates.length === 1 ? candidates[0] : undefined;
  if (!s && existing.length > 0) {
    const named = [ps.label != null ? `«${ps.label}»` : null, ps.tracking_ref != null ? `tracking number ${ps.tracking_ref}` : null].filter(Boolean).join(" with ");
    const onFile = existing.map((x) => `«${x.label}»${x.tracking_ref != null ? ` (${x.tracking_ref})` : ""}`).join(", ");
    conflict(`order ${order.key}: no single shipment is ${named} (on file: ${onFile})`, `shipments:${order.id}|${ps.label ?? ps.tracking_ref}`, ["label", "tracking_ref"]);
  }
  return s;
}

/** Whether a mail names a shipment's products more fully than the label on file: the longer text, whichever mail came first. */
const saysMore = (label: string, onFile: string): boolean => label.length > onFile.length || (label.length === onFile.length && label < onFile);

/** One mail about an order's shipments (`purchase.shipments`). Runs inside the receiver's transaction. */
export function applyPurchaseShipments(
  p: PurchaseShipmentsPayload,
  messageId: string,
  today: string = chileCalendarTodayYmd()
): { details: PurchaseShipmentsApplyDetails; retry: boolean } {
  const readAt = chileWallTimeToInstant(p.sent_at_chile).toISOString();
  const mailDay = p.sent_at_chile.slice(0, 10);
  let order = db
    .prepare(`SELECT id, order_ref, ordered_on FROM purchase_orders WHERE store = ? AND order_key = ?`)
    .get(p.store, p.order_key) as OrderRow | undefined;
  if (!order) {
    if (p.source === "courier_mail") {
      return {
        details: { order_id: null, shipments: [], detail: `order ${p.order_key} of ${p.store} is not on file yet: waiting for the store's mail` },
        retry: true,
      };
    }
    const id = Number(
      db
        .prepare(`INSERT INTO purchase_orders (store, order_ref, order_key, ordered_on, source_ref) VALUES (?, ?, ?, ?, ?)`)
        .run(p.store, p.order_ref, p.order_key, p.ordered_on, messageId).lastInsertRowid
    );
    order = { id, order_ref: p.order_ref!, ordered_on: p.ordered_on };
  } else if (p.source === "store_mail") {
    const refDiffers = order.order_ref !== p.order_ref;
    const dayDiffers = p.ordered_on != null && order.ordered_on != null && order.ordered_on !== p.ordered_on;
    if (refDiffers || dayDiffers) {
      const fields = [...(refDiffers ? ["order_ref"] : []), ...(dayDiffers ? ["ordered_on"] : [])];
      const message = `order ${p.order_key} of ${p.store} is on file as ${order.order_ref} placed ${order.ordered_on}; the mail says ${p.order_ref} placed ${p.ordered_on}`;
      throw new IngestConflict(message, [{ at: `purchase_orders:${p.store}|${p.order_key}`, fields, message }]);
    }
    if (order.ordered_on == null && p.ordered_on != null) {
      db.prepare(`UPDATE purchase_orders SET ordered_on = ? WHERE id = ?`).run(p.ordered_on, order.id);
      order.ordered_on = p.ordered_on;
    }
  }

  const out: PurchaseShipmentsApplyDetails["shipments"] = [];
  for (const ps of p.shipments) {
    const existing = shipmentsOfOrder(order.id);
    let s = shipmentNamedBy(ps, existing, { id: order.id, key: p.order_key });
    let created = false;
    if (!s) {
      if (p.source === "courier_mail") {
        return {
          details: { order_id: order.id, shipments: out, detail: `order ${p.order_key}: shipment ${ps.shipment_ref ?? ps.label} is not on file yet` },
          retry: true,
        };
      }
      if (ps.label == null) throw new Error(`purchase.shipments: a new shipment of order ${p.order_key} needs its label`);
      const ref = ps.shipment_ref ?? String(existing.length + 1);
      const id = Number(
        db.prepare(`INSERT INTO shipments (order_id, shipment_ref, label, state) VALUES (?, ?, ?, 'expected')`).run(order.id, ref, ps.label)
          .lastInsertRowid
      );
      s = loadShipment(id)!;
      created = true;
    } else if (ps.label != null && (ps.shipment_ref != null || existing.length === 1) && saysMore(ps.label, s.label)) {
      // Not where the label is what tells the order's shipments apart.
      db.prepare(`UPDATE shipments SET label = ? WHERE id = ?`).run(ps.label, s.id);
    }
    if (ps.tracking_ref != null && s.tracking_ref == null) {
      db.prepare(`UPDATE shipments SET tracking_ref = ?, carrier = ?, carrier_printed = ? WHERE id = ?`).run(
        ps.tracking_ref,
        ps.carrier,
        ps.carrier_printed,
        s.id
      );
    }
    const reading =
      ps.date != null &&
      addReading(s.id, { source: p.source, source_ref: messageId, read_at: readAt, from: ps.date.from, to: ps.date.to, precision: ps.date.precision });
    if (p.status === "shipped") setInTransit(s.id);
    if (p.status === "delivered") close(s.id, "delivered", "mail", mailDay);
    if (p.status === "cancelled") close(s.id, "cancelled", "mail", null);
    db.prepare(`UPDATE shipments SET last_news_on = MAX(COALESCE(last_news_on, ?), ?) WHERE id = ?`).run(mailDay, mailDay, s.id);
    syncTrackingWindow(s.id, today);
    syncCarrierQuestion(s.id);
    out.push({ shipment_id: s.id, created, reading, state: loadShipment(s.id)!.state });
  }
  return {
    details: {
      order_id: order.id,
      shipments: out,
      detail: `${p.store} order ${p.order_key}: ${out.length} shipment(s)${p.status ? `, ${p.status}` : ""}`,
    },
    retry: false,
  };
}

// ─── Carrier reads ───────────────────────────────────────────────────────────

/**
 * The shipments a carrier reader should read at `now` (see the module comment for the cadence),
 * after marking those whose tracking window has passed by `today`.
 */
export function shipmentsToTrack(now: Date = new Date(), today: string = chileCalendarTodayYmd()): ShipmentsToTrackResult {
  db.transaction(() => {
    const open = db.prepare(`SELECT id FROM shipments WHERE state IN ('expected', 'in_transit') ORDER BY id`).all() as { id: number }[];
    for (const s of open) syncTrackingWindow(s.id, today);
  })();
  const rows = db
    .prepare(
      `SELECT * FROM shipments
       WHERE state IN ('expected', 'in_transit') AND (carrier IS NOT NULL OR ?) AND tracking_ref IS NOT NULL AND tracking_enabled = 1
         AND tracking_window_passed_on IS NULL
       ORDER BY id`
    )
    .all(serverConfig().shipmentTracking17Track ? 1 : 0) as ShipmentRow[];
  const out: ShipmentsToTrackResult["shipments"] = [];
  for (const s of rows) {
    const latest = latestReading(s.id);
    const unconfirmed = latest != null && addDaysIso(latest.date_to, UNCONFIRMED_AFTER_DAYS) < today;
    const soon = s.state === "in_transit" || latest == null || latest.date_from <= addDaysIso(today, DUE_SOON_DAYS);
    const every = soon && !unconfirmed ? HOURLY_MS : DAILY_MS;
    if (s.tracked_at != null && now.getTime() - Date.parse(s.tracked_at) < every) continue;
    const reader = trackingReaderOf(s)!;
    out.push({ shipment_id: s.id, carrier: reader, tracking_ref: s.tracking_ref!, track17_carrier: reader === "track17" ? track17CarrierOf(s) : null });
  }
  return { shipments: out };
}

/**
 * The shipments whose number and carrier only the store's page states, at `now`: Amazon's, in
 * transit with no number, tracking on, inside the window, not asked in the last two hours. Marks
 * what it lists. A number set by hand, or one a mail states, takes a shipment off the list.
 */
export function shipmentsToLookUp(now: Date = new Date()): ShipmentsToLookUpResult {
  const rows = db
    .prepare(
      `SELECT s.id, s.shipment_ref, s.looked_up_at, o.order_ref
       FROM shipments s JOIN purchase_orders o ON o.id = s.order_id
       WHERE o.store = 'amazon' AND s.state = 'in_transit' AND s.tracking_ref IS NULL AND s.tracking_enabled = 1
         AND s.tracking_window_passed_on IS NULL
       ORDER BY s.id`
    )
    .all() as { id: number; shipment_ref: string; looked_up_at: string | null; order_ref: string }[];
  const out: ShipmentsToLookUpResult["shipments"] = [];
  for (const r of rows) {
    if (r.looked_up_at != null && now.getTime() - Date.parse(r.looked_up_at) < LOOK_UP_EVERY_MS) continue;
    db.prepare(`UPDATE shipments SET looked_up_at = ? WHERE id = ?`).run(now.toISOString(), r.id);
    out.push({ shipment_id: r.id, shipment_ref: r.shipment_ref, order_ref: r.order_ref });
  }
  return { shipments: out };
}

/** One pass of the carrier readers (`shipment.tracking`). Runs inside the receiver's transaction. */
export function applyShipmentTracking(p: ShipmentTrackingPayload): ShipmentTrackingApplyDetails {
  const applied: ShipmentTrackingApplyDetails["applied"] = [];
  for (const r of p.reads) {
    const s = loadShipment(r.shipment_id);
    if (!s) throw new Error(`shipment.tracking: no shipment ${r.shipment_id}`);
    if (trackingReaderOf(s) !== r.carrier || s.tracking_ref !== r.tracking_ref) {
      const message = `shipment ${s.id} is tracked under another carrier or number now (the read was for ${r.carrier})`;
      throw new IngestConflict(message, [{ at: `shipments:${s.id}`, fields: ["carrier", "tracking_ref"], message }]);
    }
    const readAt = new Date(r.read_at).toISOString();
    db.prepare(`UPDATE shipments SET tracked_at = ? WHERE id = ?`).run(readAt, s.id);
    let reading = false;
    if (r.eta != null && isOpen(s)) {
      // Compared with the carrier's own last date (before its first read, with the latest of any
      // source): a date set by hand after a carrier read stands until the carrier states another one.
      const latest = latestCarrierReading(s.id) ?? latestReading(s.id);
      if (!latest || latest.date_from !== r.eta.from || latest.date_to !== r.eta.to) {
        reading = addReading(s.id, {
          source: "carrier",
          source_ref: readAt,
          read_at: readAt,
          from: r.eta.from,
          to: r.eta.to,
          precision: r.eta.from === r.eta.to ? "day" : "range",
          status_code: r.status_code,
        });
      }
    }
    recordCarrierState(s.id, r.stage, r.last_event, r.status);
    if (r.status === "in_transit") setInTransit(s.id);
    if (r.status === "delivered") close(s.id, "delivered", "carrier", r.delivered_on);
    if (r.carrier === "track17") {
      // 17TRACK read the number: any question about its carrier is answered.
      resolveAppMessages(shipmentCarrierConditionKey(s.id));
      db.prepare(`UPDATE shipments SET carrier_asked_at = NULL WHERE id = ?`).run(s.id);
    }
    syncCarrierQuestion(s.id);
    applied.push({ shipment_id: s.id, reading, state: loadShipment(s.id)!.state });
  }
  for (const f of p.failures) {
    if (!f.carrier_unknown) continue;
    const s = loadShipment(f.shipment_id);
    if (!s) throw new Error(`shipment.tracking: no shipment ${f.shipment_id}`);
    // Read again at its cadence, not at once; meanwhile the person is asked.
    db.prepare(`UPDATE shipments SET tracked_at = ? WHERE id = ?`).run(new Date().toISOString(), s.id);
    syncCarrierQuestion(s.id, { unidentified: true });
  }
  return { applied, failures: p.failures.length };
}

/**
 * What the carrier says now: its stage (an `unknown` read — a code not mapped yet — leaves the stage
 * as it was), and its latest event, kept only when newer than the one on file (a carrier answering
 * from a lagging replica never moves it back). Unchanged values write nothing, so the change log
 * sees only news.
 */
function recordCarrierState(
  id: number,
  stage: ShipmentTrackingPayload["reads"][number]["stage"],
  event: ShipmentTrackingPayload["reads"][number]["last_event"],
  status: ShipmentTrackingPayload["reads"][number]["status"]
): void {
  const cur = db.prepare(`SELECT carrier_stage, last_event_at, last_event_place FROM shipments WHERE id = ?`).get(id) as
    | Pick<ShipmentRow, "carrier_stage" | "last_event_at" | "last_event_place">
    | undefined;
  if (!cur) throw new Error(`shipment.tracking: no shipment ${id}`);
  const nextStage = status === "unknown" ? cur.carrier_stage : stage;
  const at = event == null ? null : new Date(event.at).toISOString();
  const newer = at != null && (cur.last_event_at == null || at > cur.last_event_at);
  const nextAt = newer ? at : cur.last_event_at;
  const nextPlace = newer ? (event?.place ?? null) : cur.last_event_place;
  if (nextStage === cur.carrier_stage && nextAt === cur.last_event_at && nextPlace === cur.last_event_place) return;
  db.prepare(`UPDATE shipments SET carrier_stage = ?, last_event_at = ?, last_event_place = ? WHERE id = ?`).run(nextStage, nextAt, nextPlace, id);
}

// ─── By hand ─────────────────────────────────────────────────────────────────

function requireShipment(id: number, open: boolean): ShipmentRow {
  const s = loadShipment(id);
  if (!s) throw new InputError(`shipment ${id} not found`, 404);
  if (open && !isOpen(s)) throw new InputError(`shipment ${id} is already ${s.state}`, 409);
  return s;
}

export type ShipmentHandResult = { id: number; state: ShipmentState };

/** The day the person expects it: a `hand` reading, shown until a later reading arrives. */
export function setShipmentDateByHand(id: number, date: string): ShipmentHandResult {
  return db.transaction((): ShipmentHandResult => {
    const s = requireShipment(id, true);
    const n = (db.prepare(`SELECT COUNT(*) AS n FROM shipment_date_readings WHERE shipment_id = ? AND source = 'hand'`).get(id) as { n: number }).n;
    addReading(id, { source: "hand", source_ref: `hand:${n + 1}`, read_at: new Date().toISOString(), from: date, to: date, precision: "day" });
    return { id, state: s.state };
  })();
}

export function markShipmentDeliveredByHand(id: number, deliveredOn: string | null): ShipmentHandResult {
  return db.transaction((): ShipmentHandResult => {
    requireShipment(id, true);
    close(id, "delivered", "hand", deliveredOn ?? chileCalendarTodayYmd());
    syncCarrierQuestion(id);
    return { id, state: "delivered" };
  })();
}

export function cancelShipmentByHand(id: number): ShipmentHandResult {
  return db.transaction((): ShipmentHandResult => {
    requireShipment(id, true);
    close(id, "cancelled", "hand", null);
    syncCarrierQuestion(id);
    return { id, state: "cancelled" };
  })();
}

/** The carrier and number of a shipment, and whether the app reads the carrier for it. */
export function setShipmentTrackingByHand(
  id: number,
  body: { carrier: CarrierSlug | null; tracking_ref: string | null; tracking_enabled: boolean }
): ShipmentHandResult & { carrier: CarrierSlug | null; tracking_ref: string | null; tracking_enabled: boolean } {
  return db.transaction(() => {
    const s = requireShipment(id, false);
    // A new number with no carrier is asked about again; the same number keeps its question. Setting
    // either is news: a shipment past its tracking window is read again.
    db.prepare(
      `UPDATE shipments SET carrier = ?, tracking_ref = ?, tracking_enabled = ?, last_news_on = ?, tracking_window_passed_on = NULL,
         carrier_asked_at = CASE WHEN tracking_ref IS ? THEN carrier_asked_at ELSE NULL END
       WHERE id = ?`
    ).run(body.carrier, body.tracking_ref, body.tracking_enabled ? 1 : 0, chileCalendarTodayYmd(), body.tracking_ref, id);
    syncCarrierQuestion(id);
    return { id, state: s.state, carrier: body.carrier, tracking_ref: body.tracking_ref, tracking_enabled: body.tracking_enabled };
  })();
}

/** The carriers a shipment can be set to by hand, and whether 17TRACK reads a number with none. */
export function listShipmentCarriers(): ShipmentCarriersDto {
  const carriers = db.prepare(`SELECT slug, name FROM shipment_carriers ORDER BY name`).all() as { slug: CarrierSlug; name: string }[];
  return { carriers, track17: serverConfig().shipmentTracking17Track };
}

// ─── The calendar's reader ───────────────────────────────────────────────────

export type OpenShipment = {
  id: number;
  store: PurchaseStore;
  store_name: string;
  /** What names it whatever order its mails came in: its order's number and its own in it. */
  ref: string;
  label: string;
  /** The shown reading: its days, how precise, and who stated it; null while nobody stated a date. */
  date_from: string | null;
  date_to: string | null;
  precision: Precision | null;
  source: ReadingSource | null;
  /** The first day of the latest earlier reading with another first day (the date moved), else null. */
  previous_date: string | null;
  status: "expected" | "in_transit" | "unconfirmed";
  /** Where the carrier says the goods stand; null when no carrier said (or named none). */
  stage: ShipmentStage | null;
  /** The carrier's latest event (instant ISO UTC, city or null); null when none was read. */
  last_event: { at: string; place: string | null } | null;
  /** The latest event is `STALE_AFTER_DAYS` Chile days old or more: the carrier went quiet. */
  stale: boolean;
  /** Its carrier and number as stored (set by a mail or by hand), and whether the app reads it. */
  tracking: ShipmentTrackingDto;
};

/**
 * Every shipment not delivered nor cancelled nor of unknown outcome, as the calendar shows it on `today`: `unconfirmed` two
 * days past the shown reading's last day; a shipment with no date yet has null days.
 */
export function listOpenShipments(today: string): OpenShipment[] {
  const rows = db
    .prepare(
      `SELECT s.id, s.label, s.state, s.carrier_stage, s.last_event_at, s.last_event_place,
              s.carrier, s.carrier_printed, s.tracking_ref, s.tracking_enabled, s.last_news_on,
              o.order_key || '|' || s.shipment_ref AS ref, o.store, st.name AS store_name
         FROM shipments s JOIN purchase_orders o ON o.id = s.order_id JOIN purchase_stores st ON st.slug = o.store
        WHERE s.state IN ('expected', 'in_transit') ORDER BY s.id`
    )
    .all() as (Pick<
      ShipmentRow,
      "id" | "label" | "state" | "carrier_stage" | "last_event_at" | "last_event_place" | "carrier" | "carrier_printed" | "tracking_ref" | "tracking_enabled" | "last_news_on"
    > & {
    ref: string;
    store: PurchaseStore;
    store_name: string;
  })[];
  const staleOnOrBefore = chileCalendarAddDays(today, -STALE_AFTER_DAYS);
  const readingsOf = db.prepare(
    `SELECT source, read_at, date_from, date_to, precision FROM shipment_date_readings
     WHERE shipment_id = ? ORDER BY read_at DESC, id DESC`
  );
  const out: OpenShipment[] = [];
  for (const r of rows) {
    const readings = readingsOf.all(r.id) as ReadingRow[];
    const shown = readings[0];
    if (outcomeUnknown(r, readings.map((x) => x.date_to).sort().at(-1) ?? null, today)) continue;
    const previous = shown ? readings.find((x) => x.date_from !== shown.date_from) : undefined;
    out.push({
      id: r.id,
      store: r.store,
      store_name: r.store_name,
      ref: r.ref,
      label: r.label,
      date_from: shown?.date_from ?? null,
      date_to: shown?.date_to ?? null,
      precision: shown?.precision ?? null,
      source: shown?.source ?? null,
      previous_date: previous?.date_from ?? null,
      status:
        shown && addDaysIso(shown.date_to, UNCONFIRMED_AFTER_DAYS) < today ? "unconfirmed" : r.state === "in_transit" ? "in_transit" : "expected",
      stage: r.carrier_stage,
      last_event: r.last_event_at == null ? null : { at: r.last_event_at, place: r.last_event_place },
      stale: r.last_event_at != null && chileWallClockAt(new Date(r.last_event_at)).ymd <= staleOnOrBefore,
      tracking: {
        carrier: r.carrier,
        carrier_printed: r.carrier_printed,
        ref: r.tracking_ref,
        enabled: r.tracking_enabled === 1,
        page: r.tracking_ref == null ? null : trackingPage({ ...r, tracking_ref: r.tracking_ref }),
        unread: unreadReason(r, today),
      },
    });
  }
  // Dated by their first day; one with no date yet stands on today.
  const day = (s: OpenShipment) => s.date_from ?? today;
  return out.sort((a, b) => day(a).localeCompare(day(b)) || a.store.localeCompare(b.store) || a.label.localeCompare(b.label) || a.ref.localeCompare(b.ref));
}

export type DeliveredShipment = {
  id: number;
  store: PurchaseStore;
  store_name: string;
  ref: string;
  label: string;
  /** The day it arrived (a mail's day when a delivered mail closed it). */
  delivered_on: string;
  closed_by: "mail" | "carrier" | "hand";
  /** The first day of the latest reading when it arrived outside that reading's days (early or late), else null. */
  previous_date: string | null;
};

/**
 * Shipments delivered from `from` through `to` (ISO days, inclusive), for the calendar's past days
 * (docs/calendar-plan.md §2.8), by day, store and order. A cancelled shipment is not listed: it did not arrive.
 */
export function listDeliveredShipments(from: string, to: string): DeliveredShipment[] {
  const rows = db
    .prepare(
      `SELECT s.id, s.label, s.delivered_on, s.closed_by, o.order_key || '|' || s.shipment_ref AS ref, o.store, st.name AS store_name,
              (SELECT r.date_from FROM shipment_date_readings r WHERE r.shipment_id = s.id ORDER BY r.read_at DESC, r.id DESC LIMIT 1) AS shown_from,
              (SELECT r.date_to FROM shipment_date_readings r WHERE r.shipment_id = s.id ORDER BY r.read_at DESC, r.id DESC LIMIT 1) AS shown_to
         FROM shipments s JOIN purchase_orders o ON o.id = s.order_id JOIN purchase_stores st ON st.slug = o.store
        WHERE s.state = 'delivered' AND s.delivered_on BETWEEN ? AND ?
        ORDER BY s.delivered_on, o.store, s.label, o.order_key, s.shipment_ref`
    )
    .all(from, to) as {
    id: number;
    ref: string;
    label: string;
    delivered_on: string;
    closed_by: DeliveredShipment["closed_by"];
    store: PurchaseStore;
    store_name: string;
    shown_from: string | null;
    shown_to: string | null;
  }[];
  return rows.map((r) => ({
    id: r.id,
    store: r.store,
    store_name: r.store_name,
    ref: r.ref,
    label: r.label,
    delivered_on: r.delivered_on,
    closed_by: r.closed_by,
    // Inside a range it was promised for, it came on time: no earlier day to show.
    previous_date:
      r.shown_from != null && r.shown_to != null && (r.delivered_on < r.shown_from || r.delivered_on > r.shown_to) ? r.shown_from : null,
  }));
}
