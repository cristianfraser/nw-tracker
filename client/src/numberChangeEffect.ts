/**
 * How a number that changes while the page is open shows it (`AnimatedNumberFlow`'s
 * `flashOnChange`): the strip's detail cards' balance and breakdown figures flash their cell
 * green or red, and the digits switch at once. The summary cards (the page's own total, an
 * account's hero) and the P/L figures keep the rolling digits, as does a currency switch, or
 * cached figures giving way to live ones.
 *
 * Trial since 2026-11-02 — false brings back the rolling digits on every change.
 */
export const NUMBER_CHANGE_FLASH_ENABLED = true;

/** The value last shown; `flash` when showing it flashed instead of rolling (and which way). */
export type SeenValue = { shown: string; value: number; unit: string | null; flash: { up: boolean } | null };

/**
 * What showing `next` after `seen` does: null rolls the digits (or paints a first value), a
 * direction flashes the cell. It flashes only when the cell asks for it, a value was on screen
 * (`settled`: not dimmed, i.e. no `.is-loading` around it) in the same unit, and what is shown
 * differs.
 */
export function flashForChange(
  seen: SeenValue | null,
  next: { shown: string; value: number; unit: string | null },
  flashOnChange: boolean,
  settled: boolean
): { up: boolean } | null {
  if (!flashOnChange || seen == null || !settled) return null;
  if (seen.unit !== next.unit || seen.shown === next.shown) return null;
  return { up: next.value > seen.value };
}
