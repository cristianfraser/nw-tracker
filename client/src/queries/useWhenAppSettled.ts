import { useEffect, useEffectEvent } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { whenBrowserIdle } from "../browserIdle";

/** Upper bound on the wait for an idle period once no query is fetching. */
const SETTLED_IDLE_TIMEOUT_MS = 2000;
/** Where `requestIdleCallback` is missing (Safari): this long after no query is fetching. */
const SETTLED_FALLBACK_DELAY_MS = 500;

/**
 * Calls `run` while `enabled`, once the page has loaded: the first moment no query is fetching,
 * then the browser's next idle period. For work that must not compete with the page's own
 * requests and first renders, such as fetching the rows a list shows only on scroll. The caller
 * turns `enabled` off once `run` has done its part.
 */
export function useWhenAppSettled(enabled: boolean, run: () => void): void {
  const queryClient = useQueryClient();
  const start = useEffectEvent(run);
  useEffect(() => {
    if (!enabled) return;
    let cancelIdle: (() => void) | null = null;
    const startOnceSettled = () => {
      if (cancelIdle != null || queryClient.isFetching() > 0) return;
      cancelIdle = whenBrowserIdle(() => start(), { timeoutMs: SETTLED_IDLE_TIMEOUT_MS, fallbackDelayMs: SETTLED_FALLBACK_DELAY_MS });
    };
    const unsubscribe = queryClient.getQueryCache().subscribe(startOnceSettled);
    startOnceSettled();
    return () => {
      unsubscribe();
      cancelIdle?.();
    };
  }, [enabled, queryClient]);
}
