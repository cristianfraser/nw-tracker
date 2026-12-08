import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@crfrsr/ui";
import type { CalendarEventDto } from "nw-tracker-contracts/dto";
import { DEMO_BUILD } from "../../dashboardPath";
import { useCloseShipmentMutation } from "../../queries/mutations";
import { cn } from "../../cn";
import { MoreIcon } from "../icons/MoreIcon";
import { AnchoredPopover } from "../ui/AnchoredPopover";
import styles from "./DeliveryActions.module.css";
import { deliveryShipmentId } from "./deliveryShipment";

/**
 * A delivery's ⋯: closes the shipment by hand — it arrived today, or it will not come
 * (`POST /api/shipments/:id/delivered | cancel`). Both close it for good, so the choice is a
 * second click in the opened card. Drawn by the calendar page and the home «Próximos pagos» alike;
 * not on the demo, which is read-only.
 */
export function DeliveryActions({ event, compact = false }: { event: CalendarEventDto; compact?: boolean }) {
  const { t } = useTranslation();
  const ref = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const close = useCloseShipmentMutation();
  const id = deliveryShipmentId(event);
  // A delivery that already arrived (a past day's `done` event) has nothing left to close.
  if (id == null || DEMO_BUILD || event.status === "done") return null;
  const run = (action: "delivered" | "cancel") =>
    close.mutate({ id, action }, { onSuccess: () => setOpen(false) });
  return (
    <>
      <button
        ref={ref}
        type="button"
        className={cn(styles.more, compact && styles.compact, open && styles.open)}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={t("calendar.delivery.actions", { name: event.name })}
        title={t("calendar.delivery.actions", { name: event.name })}
        onClick={() => {
          close.reset();
          setOpen((o) => !o);
        }}
      >
        <MoreIcon size={compact ? 14 : 16} />
      </button>
      <AnchoredPopover triggerRef={ref} isOpen={open} onOpenChange={setOpen} ariaLabel={t("calendar.delivery.actions", { name: event.name })}>
        <div className={styles.panel}>
          <p className={styles.hint}>{t("calendar.delivery.closeHint")}</p>
          <div className={styles.buttons}>
            <Button variant="secondary" disabled={close.isPending} onClick={() => run("delivered")}>
              {close.isPending && close.variables?.action === "delivered" ? t("calendar.delivery.closing") : t("calendar.delivery.markDelivered")}
            </Button>
            <Button variant="danger" disabled={close.isPending} onClick={() => run("cancel")}>
              {close.isPending && close.variables?.action === "cancel" ? t("calendar.delivery.closing") : t("calendar.delivery.cancel")}
            </Button>
          </div>
          {close.error ? (
            <p className={styles.error} role="alert">
              {close.error.message}
            </p>
          ) : null}
        </div>
      </AnchoredPopover>
    </>
  );
}
