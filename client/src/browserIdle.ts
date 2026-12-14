/**
 * Runs `run` in the browser's next idle period, at most `timeoutMs` away; where
 * `requestIdleCallback` is missing (Safari) after `fallbackDelayMs`. Returns a cancel.
 * For low-priority work after the page's own: the idle chunk prefetch, the demo intro, a list's
 * prefetch of the rows it shows on scroll.
 */
export function whenBrowserIdle(run: () => void, { timeoutMs, fallbackDelayMs }: { timeoutMs: number; fallbackDelayMs: number }): () => void {
  if (typeof window.requestIdleCallback === "function") {
    const id = window.requestIdleCallback(() => run(), { timeout: timeoutMs });
    return () => window.cancelIdleCallback(id);
  }
  const id = window.setTimeout(run, fallbackDelayMs);
  return () => window.clearTimeout(id);
}
