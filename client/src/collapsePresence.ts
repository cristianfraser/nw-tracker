/**
 * Which rows a list draws while rows come and go: a row whose key left the list stays drawn,
 * `leaving`, where it last stood until its collapse ends; a row whose key is new is `entering`
 * until its growth ends. Pure; `useCollapsePresence` runs the animations and settles them.
 */

export type PresenceState = "present" | "entering" | "leaving";

export type PresenceEntry<T> = { key: string; item: T; state: PresenceState };

/**
 * The entries to draw for `items`, given the entries drawn last. Without `animate` (the first
 * draw, a loading or held payload, the draw right after one) every item is simply present and
 * nothing leaves. A key back while it was leaving grows again from where it is.
 */
export function nextPresence<T>(
  prev: readonly PresenceEntry<T>[] | null,
  items: readonly T[],
  keyOf: (item: T) => string,
  animate: boolean
): PresenceEntry<T>[] {
  if (prev == null || !animate) return items.map((item) => ({ key: keyOf(item), item, state: "present" }));
  const prevState = new Map(prev.map((e) => [e.key, e.state]));
  const result: PresenceEntry<T>[] = items.map((item) => {
    const key = keyOf(item);
    const was = prevState.get(key);
    return { key, item, state: was == null || was !== "present" ? "entering" : "present" };
  });
  const kept = new Set(result.map((e) => e.key));
  // A departing entry goes right after the entry it followed last time (or after the departing
  // entries inserted just before it), so it collapses where it stood.
  let at = 0;
  for (const e of prev) {
    if (kept.has(e.key)) {
      at = result.findIndex((r) => r.key === e.key) + 1;
      continue;
    }
    result.splice(at, 0, { key: e.key, item: e.item, state: "leaving" });
    at += 1;
  }
  return result;
}

/** The entries once `key`'s animation has ended: a leaving entry is gone, an entering one present. */
export function settlePresence<T>(entries: readonly PresenceEntry<T>[], key: string): PresenceEntry<T>[] {
  return entries.flatMap((e) => {
    if (e.key !== key) return [e];
    if (e.state === "leaving") return [];
    return [{ ...e, state: "present" as const }];
  });
}
