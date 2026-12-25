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

/**
 * The web font faces each theme draws with, as `document.fonts.load` takes them. A theme's faces
 * are loaded before its attribute is set and before the first render (`main.tsx`), or its first
 * frame is laid out in the fallback font. `index.html` lists the same faces' files and preloads
 * the stored theme's.
 */
export const APP_THEME_FONTS: Record<AppTheme, readonly string[]> = {
  default: ['400 1em "DM Sans"', '400 1em "JetBrains Mono"'],
  win95: [
    '400 11px "NW Win95 Sans"',
    '700 11px "NW Win95 Sans"',
    '400 11px "NW Win95 Figures"',
    '700 11px "NW Win95 Figures"',
    '400 11px "NW Win95 Mono"',
  ],
};

/** A face split by `unicode-range` loads the parts this text needs: letters, figures, accents, signs. */
const FONT_SAMPLE = "Aa0123 ñé<>\"'.,·—$%"; // convention-ok: sample glyphs for document.fonts, never shown
/** A theme switch waits this long for its faces at most: a font that fails never blocks it. */
const THEME_FONT_WAIT_MS = 150;
/**
 * The first render waits this long at most. It is the nav tree's own limit (`main.tsx`) and the two
 * waits run together, so a font that fails holds the page no longer than a slow API already may.
 * The files are preloaded from the top of `index.html` and are far smaller than the app's script
 * they arrive beside, so the wait is normally over before it starts.
 */
export const BOOT_THEME_FONT_WAIT_MS = 500;

/** Whether the theme's faces can draw now. */
export function themeFontsReady(theme: AppTheme): boolean {
  if (typeof document === "undefined" || !document.fonts) return true;
  return APP_THEME_FONTS[theme].every((face) => document.fonts.check(face, FONT_SAMPLE));
}

/**
 * Loads the theme's faces; resolves when each one is in or has failed, or after `maxWaitMs`. A face
 * that fails does not end the wait for the others.
 */
export function loadThemeFonts(theme: AppTheme, maxWaitMs: number = THEME_FONT_WAIT_MS): Promise<void> {
  if (typeof document === "undefined" || !document.fonts) return Promise.resolve();
  const loads = Promise.allSettled(APP_THEME_FONTS[theme].map((face) => document.fonts.load(face, FONT_SAMPLE))).then(
    (results) => {
      const failed = results.find((result) => result.status === "rejected");
      if (failed) console.warn(`nw-tracker: a font of theme «${theme}» did not load`, failed.reason);
    }
  );
  return Promise.race([loads, new Promise<void>((resolve) => setTimeout(resolve, maxWaitMs))]);
}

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
  const themeColor = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (!themeColor) throw new Error("index.html has no theme-color meta");
  themeColor.content = getComputedStyle(root).backgroundColor;
  // The second frame's callback runs after the first one is on screen.
  if (switching) requestAnimationFrame(() => requestAnimationFrame(() => delete root.dataset.themeSwitching));
}
