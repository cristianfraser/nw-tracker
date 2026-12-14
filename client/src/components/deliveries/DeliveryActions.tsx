import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@crfrsr/ui";
import type { CalendarEventDto } from "nw-tracker-contracts/dto";
import { chileTodayYmd } from "../../calendarMonth";
import { useCloseShipmentMutation, useSetShipmentDateMutation } from "../../queries/mutations";
import { cn } from "../../cn";
import { MoreIcon } from "../icons/MoreIcon";
import styles from "./DeliveryActions.module.css";
import { deliveryShipmentId } from "./deliveryShipment";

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
    <button
      type="button"
      className={cn(styles.more, compact && styles.compact, open && styles.open, className)}
      aria-expanded={open}
      aria-controls={panelId}
      aria-label={label}
      title={label}
      onClick={(e) => {
        // The row's own tap handler must not toggle it back.
        e.stopPropagation();
        onToggle();
      }}
    >
      <MoreIcon size={compact ? 14 : 16} />
    </button>
  );
}

/**
 * What a person can say of a delivery by hand: it arrived today, it will not come (both close it
 * for good: `POST /api/shipments/:id/delivered | cancel`), or the day they expect it (`…/date`, a
 * hand reading a later carrier date replaces). Drawn under the row by the home «Upcoming» tile and
 * the calendar page alike.
 */
export function DeliveryActionsPanel({ event, id, onDone }: { event: CalendarEventDto; id: string; onDone: () => void }) {
  const { t } = useTranslation();
  const close = useCloseShipmentMutation();
  const setDate = useSetShipmentDateMutation();
  const [dating, setDating] = useState(false);
  const [date, setDateValue] = useState(() => (event.detail?.kind === "delivery" && event.detail.dated ? event.date : chileTodayYmd()));
  const shipmentId = deliveryShipmentId(event);
  if (shipmentId == null) throw new Error(`delivery actions: event ${event.key} names no shipment`);
  const busy = close.isPending || setDate.isPending;
  const run = (action: "delivered" | "cancel") => close.mutate({ id: shipmentId, action }, { onSuccess: onDone });
  const error = close.error ?? setDate.error;
  return (
    <div id={id} className={styles.panel} onClick={(e) => e.stopPropagation()}>
      <div className={styles.buttons}>
        <Button variant="secondary" size="sm" disabled={busy} onClick={() => run("delivered")}>
          {close.isPending && close.variables?.action === "delivered" ? t("calendar.delivery.closing") : t("calendar.delivery.markDelivered")}
        </Button>
        <Button variant="secondary" size="sm" disabled={busy} aria-expanded={dating} onClick={() => setDating((d) => !d)}>
          {t("calendar.delivery.setDate")}
        </Button>
        <Button variant="danger" size="sm" disabled={busy} onClick={() => run("cancel")}>
          {close.isPending && close.variables?.action === "cancel" ? t("calendar.delivery.closing") : t("calendar.delivery.cancel")}
        </Button>
      </div>
      {dating ? (
        <form
          className={styles.dateForm}
          onSubmit={(e) => {
            e.preventDefault();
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
      <p className={styles.hint}>{t("calendar.delivery.closeHint")}</p>
      {error ? (
        <p className={styles.error} role="alert">
          {error.message}
        </p>
      ) : null}
    </div>
  );
}
