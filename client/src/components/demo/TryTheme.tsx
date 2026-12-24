import { useDisplayPreferences } from "../../context/DisplayPreferencesContext";
import { useTranslation } from "../../i18n";
import { tapPress } from "../../tapPress";
import { APP_THEMES } from "../../themePreference";
import { useWarmThemeFonts } from "../../useWarmThemeFonts";
import "./themeInvite.css";

/**
 * The hosted demo's offer of the app's other themes: one button for each theme that is not on,
 * switching in place (and persisted, as from the settings). Each button is drawn in the theme it
 * offers, not the page's (`themeInvite.css`).
 */
export function TryTheme({ i18nKey, className }: { i18nKey: "demo.about.tryTheme" | "demo.tour.tryTheme"; className?: string }) {
  const { t } = useTranslation();
  const { appTheme, setAppTheme } = useDisplayPreferences();
  const warm = useWarmThemeFonts();
  return APP_THEMES.filter((theme) => theme !== appTheme).map((theme, slot) => (
    // Keyed by place, not theme: the button stays, and keeps the focus, when the theme changes.
    <span key={slot} data-theme-scope={theme} style={{ display: "contents" }}>
      <button
        type="button"
        data-theme-invite={i18nKey === "demo.tour.tryTheme" ? "tour" : "about"}
        className={className}
        onClick={() => setAppTheme(theme)}
        {...warm}
        {...tapPress}
      >
        {t(i18nKey, { theme: t(`panelSettings.display.themes.${theme}`) })}
      </button>
    </span>
  ));
}
