import { useCallback, useEffect } from "react";
import { whenBrowserIdle } from "./browserIdle";
import { APP_THEMES, loadThemeFonts } from "./themePreference";

const WARM_IDLE_TIMEOUT_MS = 4000;
/** Where `requestIdleCallback` is missing (Safari). */
const WARM_FALLBACK_DELAY_MS = 1500;

function warm(): void {
  for (const theme of APP_THEMES) void loadThemeFonts(theme);
}

/**
 * For a control that switches the theme: every theme's faces are fetched once the browser is idle,
 * and at once when the control is pointed at or focused, so the switch does not wait for them.
 * Returns the handlers for the control.
 */
export function useWarmThemeFonts(): { onPointerEnter: () => void; onFocus: () => void } {
  useEffect(() => whenBrowserIdle(warm, { timeoutMs: WARM_IDLE_TIMEOUT_MS, fallbackDelayMs: WARM_FALLBACK_DELAY_MS }), []);
  const now = useCallback(() => warm(), []);
  return { onPointerEnter: now, onFocus: now };
}
