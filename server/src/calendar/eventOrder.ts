import type { CalendarEventDto } from "nw-tracker-contracts/dto";

type OrderedEvent = Pick<CalendarEventDto, "name" | "key"> & { amount: { value: number } | null; range_to?: string | undefined; date_to?: string | undefined };

/** Events tied on all else, by what they state (name, last day, amount); a key may hold a row's id, so it only comes last. */
export function compareEventsAsStated(a: OrderedEvent, b: OrderedEvent): number {
  const last = (e: OrderedEvent) => e.date_to ?? e.range_to ?? "";
  return (
    a.name.localeCompare(b.name) ||
    last(a).localeCompare(last(b)) ||
    (b.amount?.value ?? 0) - (a.amount?.value ?? 0) ||
    a.key.localeCompare(b.key)
  );
}
