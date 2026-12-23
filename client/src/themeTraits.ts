/**
 * Theme traits: what a theme decides that CSS cannot express, written as custom properties on the
 * root (`styles/tokens.css`, the contract block) and read by code. Components read a trait, never
 * the theme's name.
 *
 * No React component or DOM access at import: pure modules and their tests use the parsers.
 */
import { useSyncExternalStore } from "react";

/** A keyword trait; unset is the first of `values`. */
export function oneOf<T extends string>(name: string, raw: string, values: readonly T[]): T {
  if (raw === "") return values[0]!;
  if ((values as readonly string[]).includes(raw)) return raw as T;
  throw new Error(`theme trait: ${name} is «${raw}», expected one of ${values.join(", ")}`);
}

/** A number trait, with its unit when it has one; unset is null. */
export function numberToken(name: string, raw: string, unit: "px" | ""): number | null {
  if (raw === "") return null;
  const n = Number(unit && raw.endsWith(unit) ? raw.slice(0, -unit.length) : raw);
  if (!Number.isFinite(n)) throw new Error(`theme trait: ${name} is «${raw}», expected a number${unit && ` of ${unit}`}`);
  return n;
}

export type TraitReader = (name: string) => string;

/**
 * A value built from the root's custom properties, once per theme: `get` gives the same object
 * until `<html data-theme>` changes, and `use` renders again then. `remeasureOnFonts`: also reread
 * when a web font arrives (for a reader whose consumers measure text). Outside a browser the value
 * is the one with no token set.
 */
export function themeStore<T>(
  read: (get: TraitReader) => T,
  { remeasureOnFonts = false } = {}
): {
  get: () => T;
  use: () => T;
  subscribe: (listener: () => void) => () => void;
  /** Read the tokens again: for the dev panel, which writes them without changing the theme. */
  refresh: () => void;
} {
  const unset = read(() => "");
  let cached: { key: string; value: T } | null = null;
  let epoch = 0;
  const listeners = new Set<() => void>();
  const notify = () => listeners.forEach((l) => l());
  const refresh = () => {
    epoch += 1;
    notify();
  };

  const get = (): T => {
    if (typeof document === "undefined" || typeof getComputedStyle === "undefined") return unset;
    const key = `${document.documentElement.dataset.theme ?? ""}|${epoch}`;
    if (cached?.key !== key) {
      const style = getComputedStyle(document.documentElement);
      cached = { key, value: read((name) => style.getPropertyValue(name).trim()) };
    }
    return cached.value;
  };

  if (typeof document !== "undefined") {
    if (typeof MutationObserver !== "undefined") {
      new MutationObserver(notify).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    }
    // Text measured before a web font arrived was measured in the fallback: measure again.
    if (remeasureOnFonts) {
      document.fonts?.addEventListener("loadingdone", refresh);
    }
  }

  const subscribe = (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  return { get, use: () => useSyncExternalStore(subscribe, get, () => unset), subscribe, refresh };
}
