import { useDisplayPreferences } from "../../context/DisplayPreferencesContext";
import { useTranslation } from "../../i18n";
import { APP_THEMES } from "../../themePreference";

/**
 * The hosted demo's offer of the app's other themes: one button for each theme that is not on,
 * switching in place (and persisted, as from the settings).
 */
export function TryTheme({ i18nKey, className }: { i18nKey: "demo.about.tryTheme" | "demo.tour.tryTheme"; className?: string }) {
  const { t } = useTranslation();
  const { appTheme, setAppTheme } = useDisplayPreferences();
  return APP_THEMES.filter((theme) => theme !== appTheme).map((theme, slot) => (
    // Keyed by place, not theme: the button stays, and keeps the focus, when the theme changes.
    <button key={slot} type="button" className={className} onClick={() => setAppTheme(theme)}>
      {t(i18nKey, { theme: t(`panelSettings.display.themes.${theme}`) })}
    </button>
  ));
}
