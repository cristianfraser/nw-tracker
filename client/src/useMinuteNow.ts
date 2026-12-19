import { useSyncExternalStore } from "react";
import { msToNextMinute } from "./dashboardClocks";

/*
 * One minute tick shared by every clock on screen: a timer re-armed for the start of each minute
 * (so the clocks turn over together, on the minute, without drifting), and a fresh reading when the
 * tab comes back (a hidden tab's timers are throttled).
 */
let now = Date.now();
let timer: ReturnType<typeof setTimeout> | null = null;
const listeners = new Set<() => void>();

function emit() {
  now = Date.now();
  for (const l of listeners) l();
}

function arm() {
  if (timer != null) clearTimeout(timer);
  // A little past the minute, so the reading is on the new minute.
  timer = setTimeout(() => {
    emit();
    arm();
  }, msToNextMinute(Date.now()) + 50);
}

function onVisibility() {
  if (document.visibilityState !== "visible") return;
  emit();
  arm();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1) {
    now = Date.now();
    arm();
    document.addEventListener("visibilitychange", onVisibility);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      if (timer != null) clearTimeout(timer);
      timer = null;
      document.removeEventListener("visibilitychange", onVisibility);
    }
  };
}

function snapshot(): number {
  return now;
}

/** The time now, as epoch milliseconds, updated at the start of every minute. */
export function useMinuteNow(): number {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}
