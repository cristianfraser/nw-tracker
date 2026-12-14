import type { TFunction } from "i18next";
import type { CalendarEventDto } from "nw-tracker-contracts/dto";
import { formatDateTimeLabel } from "../../formatDateLabel";

type DeliveryDetail = Extract<NonNullable<CalendarEventDto["detail"]>, { kind: "delivery" }>;

/** The status word a delivery row shows where it has no city (keys under `calendar.delivery.word`). */
export type DeliveryWord =
  | "ordered"
  | "labelCreated"
  | "sent"
  | "outForDelivery"
  | "pickup"
  | "failedAttempt"
  | "held"
  | "arrived"
  | "delivered";

/**
 * The value slot of a delivery row (docs/mockups/delivery-row-states.html): the city of the
 * carrier's latest event while the goods move normally, else a word for where they stand —
 * delivered on its day, «arrived?» once past its date with no signal, the carrier's stage when it
 * names one beyond moving, «shipped» moving with no city, «ordered» while no carrier said anything.
 */
export function deliveryValueSlot(detail: DeliveryDetail): { place: string } | { word: DeliveryWord } {
  if (detail.status === "delivered" || detail.stage === "delivered") return { word: "delivered" };
  if (detail.status === "unconfirmed") return { word: "arrived" };
  switch (detail.stage) {
    case "out_for_delivery":
      return { word: "outForDelivery" };
    case "available_for_pickup":
      return { word: "pickup" };
    case "delivery_failed":
      return { word: "failedAttempt" };
    case "held":
      return { word: "held" };
    case "label_created":
      return { word: "labelCreated" };
    case "in_transit":
    case null:
      break;
  }
  const moving = detail.stage === "in_transit" || detail.status === "in_transit";
  if (moving && detail.last_event?.place) return { place: detail.last_event.place };
  return { word: moving ? "sent" : "ordered" };
}

/** How long ago the carrier's latest event was, as the row prints it (at render: it ages). */
export function deliveryUpdatedAgo(t: TFunction, atIso: string, now: Date): string {
  const minutes = Math.max(0, Math.floor((now.getTime() - Date.parse(atIso)) / 60_000));
  if (minutes < 1) return t("calendar.delivery.updated.justNow");
  if (minutes < 60) return t("calendar.delivery.updated.minutes", { n: minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t("calendar.delivery.updated.hours", { n: hours });
  return t("calendar.delivery.updated.days", { n: Math.floor(hours / 24) });
}

/** The latest event on hover: its local time and city. */
export function deliveryLastEventHint(t: TFunction, lastEvent: NonNullable<DeliveryDetail["last_event"]>): string {
  const when = formatDateTimeLabel(new Date(lastEvent.at));
  return lastEvent.place
    ? t("calendar.delivery.lastEventPlace", { when, place: lastEvent.place })
    : t("calendar.delivery.lastEvent", { when });
}

export function deliveryValueText(t: TFunction, slot: ReturnType<typeof deliveryValueSlot>): string {
  return "place" in slot ? slot.place : t(`calendar.delivery.word.${slot.word}`);
}
