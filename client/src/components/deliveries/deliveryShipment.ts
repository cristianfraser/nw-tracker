import { DEMO_BUILD } from "../../dashboardPath";
import type { CalendarEventDto } from "nw-tracker-contracts/dto";

/** The shipment a calendar event stands for (a `delivery` event's source), else null. */
export function deliveryShipmentId(event: Pick<CalendarEventDto, "kind" | "source" | "key">): number | null {
  if (event.kind !== "delivery") return null;
  if (event.source.type !== "shipment") throw new Error(`calendar: delivery ${event.key} names no shipment`);
  const id = Number(event.source.ref);
  if (!Number.isInteger(id) || id <= 0) throw new Error(`calendar: delivery ${event.key} names shipment «${event.source.ref}»`);
  return id;
}

/**
 * Whether a delivery row has actions: an open shipment, off the demo (read-only). A past day's
 * `done` event already arrived — nothing left to do.
 */
export function deliveryHasActions(event: CalendarEventDto): boolean {
  return deliveryShipmentId(event) != null && !DEMO_BUILD && event.status !== "done";
}

/** Whether the pointer hovers (a desktop): the ⋯ shows on hover there; on touch the row tap opens the actions. */
export function pointerHovers(): boolean {
  return typeof window !== "undefined" && window.matchMedia("(hover: hover) and (pointer: fine)").matches;
}
