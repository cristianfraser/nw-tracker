/**
 * The app theme (look and colours), a global display preference like the chart style: the stored
 * value is authoritative, and the preferences provider writes it to `<html data-theme>`, which is
 * all the CSS keys on. `default` is `styles/tokens.css`; every other theme is one file in
 * `styles/themes/` imported by `index.css`, plus its label `panelSettings.display.themes.<id>` and
 * the chart styles it offers (`chartStylePreference.ts`).
 *
 * `index.html` sets the attribute before the first paint from its own copy of this list
 * (`themePreference.test.ts` holds the two together).
 */
export const APP_THEMES = ["default", "win95"] as const;
export type AppTheme = (typeof APP_THEMES)[number];

export const APP_THEME_LS_KEY = "nw-tracker.theme";

export function isAppTheme(v: unknown): v is AppTheme {
  return typeof v === "string" && (APP_THEMES as readonly string[]).includes(v);
}

export function persistAppTheme(theme: AppTheme): void {
  try {
    localStorage.setItem(APP_THEME_LS_KEY, theme);
  } catch {
    /* ignore (private mode / node tests) */
  }
}

/** Stored value if valid; otherwise `default`. */
export function readInitialAppTheme(): AppTheme {
  try {
    const stored = localStorage.getItem(APP_THEME_LS_KEY);
    if (isAppTheme(stored)) return stored;
  } catch {
    /* ignore */
  }
  return "default";
}

/**
 * `<html data-theme>`, set for every theme, `default` included. A change holds every transition off
 * (`data-theme-switching`, `styles/motion.css`) until the new theme's first frame is painted, so
 * that frame is complete and nothing slides or fades over from the old look.
 */
export function setThemeAttribute(theme: AppTheme): void {
  const root = document.documentElement;
  if (root.dataset.theme === theme) return;
  const switching = root.dataset.theme !== undefined;
  if (switching) root.dataset.themeSwitching = "";
  root.dataset.theme = theme;
  // The second frame's callback runs after the first one is on screen.
  if (switching) requestAnimationFrame(() => requestAnimationFrame(() => delete root.dataset.themeSwitching));
}
