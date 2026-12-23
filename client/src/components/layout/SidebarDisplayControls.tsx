import { useTranslation } from "../../i18n";
import { Tooltip } from "../ui/Tooltip";
import { useDisplayPreferences } from "../../context/DisplayPreferencesContext";
import { cn } from "../../cn";
import { useCurrencies, useOffHoursPricesSetting, useSetOffHoursPrices } from "../../queries/hooks";
import { MoonIcon } from "../icons/MoonIcon";
import { CurrencyPicker } from "./CurrencyPicker";
import styles from "./SidebarDisplayControls.module.css";

/** The picker's options until `/api/currencies` answers (the current unit always listed). */
const FALLBACK_UNITS = ["clp", "usd"] as const; // convention-ok: the picker's options until /api/currencies answers

function unitRank(code: string): number {
  const i = (FALLBACK_UNITS as readonly string[]).indexOf(code);
  return i < 0 ? FALLBACK_UNITS.length : i;
}

/**
 * The display controls at the top of the sidebar's scroll area, scrolled out of sight until the
 * sidebar is scrolled back to its top (`AppSidebar`): the display currency — the core
 * currencies the server loads (`/api/currencies`), as a chip (`CurrencyPicker`) — and the
 * off-hours prices moon. On a phone they come with the sidebar, in the nav drawer. (Período/Rango
 * live on each chart/table — per-surface controls, `surfaceDisplayPrefs.ts`; the number format and
 * chart style are in the settings panel, `/panel/settings`.)
 */
export function SidebarDisplayControls() {
  const { t } = useTranslation();
  const { displayUnit, setDisplayUnit } = useDisplayPreferences();
  const { data: currencies } = useCurrencies();
  // Pesos and dollars first, as the toggle always listed them; any other core currency after.
  const loaded = currencies?.currencies
    .filter((c) => c.tier === "core")
    .map((c) => c.code)
    .sort((a, b) => unitRank(a) - unitRank(b) || a.localeCompare(b));
  const codes = loaded && loaded.length > 0 ? loaded : [...FALLBACK_UNITS];
  const options = codes.includes(displayUnit) ? codes : [...codes, displayUnit];
  const offHours = useOffHoursPricesSetting();
  const setOffHours = useSetOffHoursPrices();
  const offHoursOn = setOffHours.isPending ? setOffHours.variables === true : offHours.data?.enabled === true;

  return (
    <div className={styles.row} role="toolbar" data-tour="display-controls" aria-label={t("app.displayPreferences.toolbarAria")}>
      <CurrencyPicker value={displayUnit} options={options} onChange={setDisplayUnit} />
      {offHours.data?.available ? (
        <Tooltip content={t("app.displayPreferences.offHoursPricesHint")}>
          <button
            type="button"
            data-track="off-hours-prices"
            className={cn(styles.offHours, offHoursOn && styles.offHoursOn)}
            aria-pressed={offHoursOn}
            aria-label={t("app.displayPreferences.offHoursPrices")}
            disabled={setOffHours.isPending}
            onClick={() => setOffHours.mutate(!offHoursOn)}
          >
            <MoonIcon size={13} />
          </button>
        </Tooltip>
      ) : null}
    </div>
  );
}
