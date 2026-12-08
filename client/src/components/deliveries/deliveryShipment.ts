import type { CalendarEventDto } from "nw-tracker-contracts/dto";

/** The shipment a calendar event stands for (a `delivery` event's source), else null. */
export function deliveryShipmentId(event: Pick<CalendarEventDto, "kind" | "source" | "key">): number | null {
  if (event.kind !== "delivery") return null;
  if (event.source.type !== "shipment") throw new Error(`calendar: delivery ${event.key} names no shipment`);
  const id = Number(event.source.ref);
  if (!Number.isInteger(id) || id <= 0) throw new Error(`calendar: delivery ${event.key} names shipment «${event.source.ref}»`);
  return id;
}
