import { useSyncExternalStore } from "react";
import { Button, ListBox, ListBoxItem, Popover, Select, SelectValue } from "react-aria-components";
import { useTranslation } from "../../i18n";
import { ChevronIcon } from "../ui/ChevronIcon";
import { CheckPixelIcon } from "../icons/pixelIcons";
import styles from "./CurrencyPicker.module.css";

const COARSE_POINTER_QUERY = "(pointer: coarse)";

function coarsePointerList(): MediaQueryList | null {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return null;
  return window.matchMedia(COARSE_POINTER_QUERY);
}

function subscribeCoarse(onChange: () => void): () => void {
  const mql = coarsePointerList();
  mql?.addEventListener("change", onChange);
  return () => mql?.removeEventListener("change", onChange);
}

/** A touch screen: the picker opens the system's own list there. Non-browser contexts: false. */
function useIsCoarsePointer(): boolean {
  return useSyncExternalStore(subscribeCoarse, () => coarsePointerList()?.matches ?? false, () => false);
}

/** The currency's name in the UI language (any ISO code the server lists), read at render time. */
function currencyName(code: string, language: string): string {
  return new Intl.DisplayNames([language], { type: "currency" }).of(code.toUpperCase()) ?? code.toUpperCase();
}

/**
 * The display-currency chip in the sidebar: its code and a chevron. With a mouse it opens a black
 * menu below it (codes and names, the current one checked); on a touch screen the same chip is a native `<select>` laid over it, so the phone's own picker opens.
 */
export function CurrencyPicker({
  value,
  options,
  onChange,
}: {
  value: string;
  options: readonly string[];
  onChange: (code: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const coarse = useIsCoarsePointer();
  const label = t("app.displayPreferences.toolbarAria");

  if (coarse) {
    return (
      <label className={styles.trigger} data-drop-down="">
        <span className={styles.code}>{value.toUpperCase()}</span>
        <ChevronIcon className={styles.chevron} />
        <select
          className={styles.native}
          name="nw-global-du"
          data-track="currency"
          aria-label={label}
          value={value}
          onChange={(e) => onChange(e.target.value)}
        >
          {options.map((code) => (
            <option key={code} value={code}>
              {`${code.toUpperCase()} · ${currencyName(code, i18n.language)}`}
            </option>
          ))}
        </select>
      </label>
    );
  }

  return (
    <Select
      aria-label={label}
      value={value}
      onChange={(key) => {
        if (key != null) onChange(String(key));
      }}
    >
      <Button className={styles.trigger} data-drop-down="">
        <SelectValue className={styles.code}>{value.toUpperCase()}</SelectValue>
        <ChevronIcon className={styles.chevron} />
      </Button>
      <Popover placement="bottom start" offset={6} className={styles.popover} data-drop-list="ticks">
        <div className={styles.menuTitle}>{t("app.displayPreferences.currencyMenuTitle")}</div>
        <ListBox className={styles.list}>
          {options.map((code) => (
            <ListBoxItem
              key={code}
              id={code}
              data-track={`currency:${code}`}
              textValue={code.toUpperCase()}
              className={styles.item}
            >
              {({ isSelected }) => (
                <>
                  <span className={styles.itemCode}>{code.toUpperCase()}</span>
                  <span className={styles.itemName}>{currencyName(code, i18n.language)}</span>
                  {isSelected ? <CheckPixelIcon className={styles.check} /> : null}
                </>
              )}
            </ListBoxItem>
          ))}
        </ListBox>
      </Popover>
    </Select>
  );
}
