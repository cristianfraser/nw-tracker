import { useCallback, useSyncExternalStore } from "react";

/**
 * Which folded groups of the dashboard cards' breakdowns the viewer opened, by the group's route
 * (one choice per group, whichever card draws it), kept in localStorage like the sidebar's. A
 * group starts closed.
 */
const STORAGE_KEY = "nw-tracker.cardBreakdownOpen.v1";

type Choices = Record<string, boolean>;

let choices: Choices | null = null;
const listeners = new Set<() => void>();

function read(): Choices {
  if (choices) return choices;
  choices = {};
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    // json-ok: only boolean entries of an object are kept below
    const parsed = raw ? (JSON.parse(raw) as unknown) : null;
    if (parsed != null && typeof parsed === "object" && !Array.isArray(parsed)) {
      for (const [key, open] of Object.entries(parsed)) if (open === true) choices[key] = true;
    }
  } catch {
    // Storage unavailable (private mode): every group starts closed.
  }
  return choices;
}

function setOpen(key: string, open: boolean) {
  const next = { ...read() };
  if (open) next[key] = true;
  else delete next[key];
  choices = next;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Storage unavailable: the choice lasts this page view.
  }
  for (const l of listeners) l();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Whether the group keyed `key` is open, and a toggle. */
export function useBreakdownGroupOpen(key: string): [boolean, () => void] {
  const open = useSyncExternalStore(subscribe, () => read()[key] === true);
  const toggle = useCallback(() => setOpen(key, !(read()[key] === true)), [key]);
  return [open, toggle];
}
