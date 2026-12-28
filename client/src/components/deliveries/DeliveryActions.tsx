import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@crfrsr/ui";
import type { CalendarEventDto, ShipmentTrackingDto } from "nw-tracker-contracts/dto";
import { chileTodayYmd } from "../../calendarMonth";
import { useCloseShipmentMutation, useSetShipmentDateMutation, useSetShipmentTrackingMutation } from "../../queries/mutations";
import { useShipmentCarriers } from "../../queries/hooks";
import { cn } from "../../cn";
import { ArrowUpRightIcon } from "../icons/ArrowUpRightIcon";
import { MoreIcon } from "../icons/MoreIcon";
import styles from "./DeliveryActions.module.css";
import { deliveryShipmentId } from "./deliveryShipment";
import { Tooltip } from "../ui/Tooltip";
import { useFormCheck } from "../ui/formCheck";

/**
 * A delivery's ⋯: opens its actions on a line under the row (`DeliveryActionsPanel`). On the home
 * tile it shares the value's cell and shows on hover or focus; on touch it is visually hidden (the
 * row tap opens the line) but stays the control a keyboard or a screen reader uses.
 */
export function DeliveryMoreButton({
  event,
  open,
  onToggle,
  panelId,
  compact = false,
  className,
}: {
  event: CalendarEventDto;
  open: boolean;
  onToggle: () => void;
  panelId: string;
  compact?: boolean;
  className?: string;
}) {
  const { t } = useTranslation();
  const label = t("calendar.delivery.actions", { name: event.name });
  return (
    <Tooltip content={label}>
      <button
        type="button"
        className={cn(styles.more, compact && styles.compact, open && styles.open, className)}
        aria-expanded={open}
        data-ui-sound="expander"
        aria-controls={panelId}
        aria-label={label}
        onClick={(e) => {
          // The row's own tap handler must not toggle it back.
          e.stopPropagation();
          onToggle();
        }}
      >
        <MoreIcon size={compact ? 14 : 16} />
      </button>
    </Tooltip>
  );
}

/**
 * What a person can say of a delivery by hand: it arrived today, it will not come (both close it
 * for good: `POST /api/shipments/:id/delivered | cancel`), the day they expect it (`…/date`, a
 * hand reading a later carrier date replaces), or its carrier and number (`…/tracking`). The date
 * and the carrier open their form under the buttons, one at a time (the carrier form already open while no number is on file); a number on file is shown with
 * a link to the page that tracks it (its carrier's, else 17TRACK's; a new tab). Drawn under the row by the
 * home «Upcoming» tile and the calendar page alike.
 */
export function DeliveryActionsPanel({ event, id, onDone }: { event: CalendarEventDto; id: string; onDone: () => void }) {
  const { t } = useTranslation();
  const close = useCloseShipmentMutation();
  const setDate = useSetShipmentDateMutation();
  // A delivery with no tracking number opens its number form at once: the number is what it waits for.
  const [form, setForm] = useState<"date" | "tracking" | null>(() => (event.detail?.kind === "delivery" && event.detail.tracking?.ref == null ? "tracking" : null));
  const toggle = (f: "date" | "tracking") => setForm((cur) => (cur === f ? null : f));
  const [date, setDateValue] = useState(() => (event.detail?.kind === "delivery" && event.detail.dated ? event.date : chileTodayYmd()));
  const shipmentId = deliveryShipmentId(event);
  if (shipmentId == null) throw new Error(`delivery actions: event ${event.key} names no shipment`);
  const tracking = event.detail?.kind === "delivery" ? event.detail.tracking : null;
  if (tracking == null) throw new Error(`delivery actions: event ${event.key} is not an open delivery`);
  const busy = close.isPending || setDate.isPending;
  const formCheck = useFormCheck();
  const run = (action: "delivered" | "cancel") => close.mutate({ id: shipmentId, action }, { onSuccess: onDone });
  const error = close.error ?? setDate.error;
  return (
    <div id={id} className={styles.panel} onClick={(e) => e.stopPropagation()}>
      <div className={styles.buttons}>
        <Button variant="secondary" size="sm" disabled={busy} onClick={() => run("delivered")}>
          {close.isPending && close.variables?.action === "delivered" ? t("calendar.delivery.closing") : t("calendar.delivery.markDelivered")}
        </Button>
        <Button variant="secondary" size="sm" disabled={busy} aria-expanded={form === "date"} onClick={() => toggle("date")}>
          {t("calendar.delivery.setDate")}
        </Button>
        <Button variant="secondary" size="sm" disabled={busy} aria-expanded={form === "tracking"} onClick={() => toggle("tracking")}>
          {t("calendar.delivery.tracking")}
        </Button>
        <Button variant="danger" size="sm" disabled={busy} onClick={() => run("cancel")}>
          {close.isPending && close.variables?.action === "cancel" ? t("calendar.delivery.closing") : t("calendar.delivery.cancel")}
        </Button>
      </div>
      {tracking.page != null && tracking.ref != null ? (
        <TrackingPageLine trackingRef={tracking.ref} page={tracking.page} />
      ) : null}
      {tracking.unread != null ? <p className={styles.hint}>{t(`calendar.delivery.unread.${tracking.unread}`)}</p> : null}
      {form === "date" ? (
        <form
          className={styles.dateForm}
          noValidate={formCheck.noValidate}
          onSubmit={(e) => {
            e.preventDefault();
            if (!formCheck.check(e.currentTarget)) return;
            setDate.mutate({ id: shipmentId, date }, { onSuccess: onDone });
          }}
        >
          <label>
            {t("calendar.delivery.dateLabel")}{" "}
            <input type="date" value={date} required disabled={busy} onChange={(e) => setDateValue(e.target.value)} />
          </label>
          <Button type="submit" size="sm" disabled={busy || date === ""}>
            {setDate.isPending ? t("common.saving") : t("common.save")}
          </Button>
        </form>
      ) : null}
      {form === "tracking" ? <TrackingForm shipmentId={shipmentId} tracking={tracking} disabled={busy} onDone={onDone} /> : null}
      <p className={styles.hint}>{t("calendar.delivery.closeHint")}</p>
      {error ? (
        <p className={styles.error} role="alert">
          {error.message}
        </p>
      ) : null}
    </div>
  );
}

/** The tracking number, selectable, and the server's page for it, which opens in a new tab. */
function TrackingPageLine({ trackingRef, page }: { trackingRef: string; page: NonNullable<ShipmentTrackingDto["page"]> }) {
  const { t } = useTranslation();
  const label = t(`calendar.delivery.trackPage.${page.site}`);
  return (
    <div className={styles.trackLine}>
      <span className={styles.trackRef}>{t("calendar.delivery.trackingNumber", { ref: trackingRef })}</span>
      <a className={styles.trackLink} href={page.url} target="_blank" rel="noopener noreferrer" aria-label={t("calendar.delivery.trackPageNewTab", { label })}>
        {label}
        <ArrowUpRightIcon size={14} />
      </a>
    </div>
  );
}

type CarrierSlug = NonNullable<ShipmentTrackingDto["carrier"]>;
/** A tracking number as `setShipmentTrackingSchema` takes it. */
const TRACKING_REF = /^[A-Za-z0-9-]{4,40}$/;

/**
 * A delivery's carrier and tracking number, and whether the app reads it (`POST
 * /api/shipments/:id/tracking`): the answer to «Which carrier is this?». «None» leaves the number to
 * 17TRACK while the server has it on; the carrier the mail printed is named for reference.
 */
function TrackingForm({
  shipmentId,
  tracking,
  disabled,
  onDone,
}: {
  shipmentId: number;
  tracking: ShipmentTrackingDto;
  disabled: boolean;
  onDone: () => void;
}) {
  const { t } = useTranslation();
  const carriers = useShipmentCarriers(true);
  const save = useSetShipmentTrackingMutation();
  const [carrier, setCarrier] = useState<CarrierSlug | "">(tracking.carrier ?? "");
  const [ref, setRef] = useState(tracking.ref ?? "");
  const [enabled, setEnabled] = useState(tracking.enabled);
  const [invalid, setInvalid] = useState<string | null>(null);
  const off = disabled || save.isPending;
  return (
    <form
      className={styles.trackingForm}
      onSubmit={(e) => {
        e.preventDefault();
        const number = ref.trim();
        // The route's own rules, said in the person's language before the request.
        const problem =
          number !== "" && !TRACKING_REF.test(number)
            ? t("calendar.delivery.trackingRefInvalid")
            : carrier !== "" && number === ""
              ? t("calendar.delivery.carrierNeedsRef")
              : null;
        setInvalid(problem);
        if (problem != null) return;
        save.mutate(
          { id: shipmentId, body: { carrier: carrier === "" ? null : carrier, tracking_ref: number === "" ? null : number, tracking_enabled: enabled } },
          { onSuccess: onDone }
        );
      }}
    >
      <label>
        {t("calendar.delivery.carrierLabel")}{" "}
        <select value={carrier} disabled={off || carriers.data == null} onChange={(e) => setCarrier(e.target.value as CarrierSlug | "")}>
          <option value="">{carriers.data?.track17 ? t("calendar.delivery.carrierNone17track") : t("calendar.delivery.carrierNone")}</option>
          {(carriers.data?.carriers ?? []).map((c) => (
            <option key={c.slug} value={c.slug}>
              {c.name}
            </option>
          ))}
          {/* The stored carrier shows while the list loads. */}
          {carriers.data == null && tracking.carrier != null ? <option value={tracking.carrier}>{tracking.carrier}</option> : null}
        </select>
      </label>
      <label>
        {t("calendar.delivery.trackingRefLabel")}{" "}
        <input type="text" value={ref} disabled={off} autoComplete="off" spellCheck={false} maxLength={40} onChange={(e) => setRef(e.target.value)} />
      </label>
      <label className={styles.check}>
        <input type="checkbox" checked={enabled} disabled={off} onChange={(e) => setEnabled(e.target.checked)} /> <span data-focus-label="">{t("calendar.delivery.trackingEnabled")}</span>
      </label>
      <Button type="submit" size="sm" disabled={off}>
        {save.isPending ? t("common.saving") : t("common.save")}
      </Button>
      {tracking.carrier_printed != null ? <p className={styles.hint}>{t("calendar.delivery.mailNames", { carrier: tracking.carrier_printed })}</p> : null}
      {invalid != null || save.error ? (
        <p className={styles.error} role="alert">
          {invalid ?? save.error?.message}
        </p>
      ) : null}
    </form>
  );
}
