import { useCallback, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { cn } from "../../cn";
import { useTranslation } from "../../i18n";
import { oneOf, themeStore } from "../../themeTraits";
import { AnchoredPopover } from "./AnchoredPopover";
import { Pill } from "./Pill";
import { popupCloseSound } from "./popupCloseSound";
import styles from "./PillPicker.module.css";

export type PillPickerOption = {
  key: string;
  label: string;
  /** Pill background; omitted = the neutral pill. */
  color?: string;
};

/** How a theme draws the open options (`--picker-look`): a cloud of pills, or a list box. */
const pickerLook = themeStore((get) => oneOf("--picker-look", get("--picker-look"), ["pills", "list"]));

/** In a list box the arrows, Home and End move the focus between the rows, stopping at the ends. */
function moveInListBox(e: KeyboardEvent<HTMLDivElement>) {
  const rows = [...e.currentTarget.querySelectorAll<HTMLElement>(':scope > [role="option"]')];
  const at = rows.indexOf(document.activeElement as HTMLElement);
  const last = rows.length - 1;
  const to = { ArrowUp: Math.max(at - 1, 0), ArrowDown: Math.min(at + 1, last), Home: 0, End: last }[e.key];
  if (to === undefined || e.altKey || e.ctrlKey || e.metaKey) return;
  e.preventDefault();
  rows[to]?.focus();
}

function hoverColor(hex: string): string {
  return `color-mix(in srgb, ${hex} var(--fill-hover-mix, 78%), black)`;
}

/**
 * A value shown as a pill that opens a popover of option pills. A set value shows a floating ×
 * on hover that clears it (touch screens clear from the popover's own clear entry); an unset
 * value shows `emptyLabel` as a muted pill. `readOnly` draws the pill alone, never clickable.
 */
export function PillPicker({
  value,
  emptyLabel,
  options,
  onSelect,
  onClear,
  clearLabel,
  ariaLabel,
  pending = false,
  readOnly = false,
  footer,
}: {
  value: PillPickerOption | null;
  emptyLabel: string;
  options: readonly PillPickerOption[];
  onSelect: (key: string) => void;
  onClear: () => void;
  clearLabel: string;
  ariaLabel: string;
  pending?: boolean;
  readOnly?: boolean;
  /** Extra controls under the options (a «one-off» checkbox, a «new group» action). */
  footer?: ReactNode;
}) {
  const triggerRef = useRef<HTMLSpanElement>(null);
  const [open, setOpen] = useState(false);
  const shown = value ?? { key: "", label: emptyLabel };
  const color = value?.color;
  const { t } = useTranslation();
  const listBox = pickerLook.use() === "list";
  // One colour on every option says nothing apart: a theme that draws swatches gives it none.
  const oneColour = options.length > 0 && new Set([...options, ...(value ? [value] : [])].map((o) => o.color)).size === 1;
  const noSwatch = oneColour ? { "data-swatch": undefined } : {};
  // A list box opens with the focus on the current row, so the arrows start from there.
  const focusCurrentRow = useCallback((box: HTMLDivElement | null) => {
    const row =
      box?.querySelector<HTMLElement>(':scope > [aria-selected="true"]') ?? box?.querySelector<HTMLElement>(':scope > [role="option"]');
    if (!box || !row) return;
    // Scrolled by hand: `focus` would scroll the page too, before the popup is in its place.
    row.focus({ preventScroll: true });
    box.scrollTop = row.offsetTop - box.offsetTop + row.offsetHeight - box.clientHeight;
  }, []);
  // Nothing to choose and no footer would open an empty sliver.
  const noneRow = options.length === 0 && !value && (listBox || !footer);

  if (readOnly) {
    return (
      <Pill size="small" uppercase={false} label={shown.label} backgroundColor={color} className={styles.pill} />
    );
  }

  return (
    <span ref={triggerRef} className={cn(styles.wrap, pending && styles.pending)} data-cursor={pending ? "" : undefined}>
      <Pill
        size="small"
        uppercase={false}
        label={shown.label}
        {...noSwatch}
        backgroundColor={color}
        hoverBackgroundColor={color ? hoverColor(color) : undefined}
        className={cn(styles.pill, !value && styles.empty)}
        aria-label={ariaLabel}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-busy={pending || undefined}
        onClick={() => {
          if (!pending) setOpen(true);
        }}
      />
      {value ? (
        <button
          type="button"
          className={styles.clear}
          data-face=""
          data-pill-clear=""
          aria-label={clearLabel}
          disabled={pending}
          onClick={(e) => {
            e.stopPropagation();
            onClear();
          }}
        >
          ×
        </button>
      ) : null}
      <AnchoredPopover
        triggerRef={triggerRef}
        isOpen={open}
        onOpenChange={setOpen}
        ariaLabel={ariaLabel}
        className={styles.popover}
      >
        <div
          ref={listBox ? focusCurrentRow : undefined}
          className={styles.options}
          data-list-box={listBox ? "" : undefined}
          role="listbox"
          aria-label={ariaLabel}
          onKeyDown={listBox ? moveInListBox : undefined}
          onKeyDownCapture={listBox ? popupCloseSound : undefined}
        >
          {options.map((o) => (
            <Pill
              key={o.key}
              size="small"
              uppercase={false}
              role="option"
              aria-selected={o.key === value?.key}
              label={o.label}
              {...noSwatch}
              backgroundColor={o.color}
              hoverBackgroundColor={o.color ? hoverColor(o.color) : undefined}
              className={cn(styles.option, o.key === value?.key && styles.optionActive)}
              onClick={() => {
                setOpen(false);
                if (o.key !== value?.key) onSelect(o.key);
              }}
            />
          ))}
          {listBox && value ? (
            <>
              <div role="separator" data-list-separator="" />
              <Pill
                size="small"
                uppercase={false}
                role="option"
                aria-selected={false}
                label={clearLabel}
                onClick={() => {
                  setOpen(false);
                  onClear();
                }}
              />
            </>
          ) : null}
          {noneRow ? (
            <Pill
              size="small"
              uppercase={false}
              role="option"
              aria-selected={false}
              label={t("common.noneOption")}
              onClick={() => setOpen(false)}
            />
          ) : null}
        </div>
        {(value && !listBox) || footer ? (
          <div className={styles.footer} onKeyDownCapture={listBox ? popupCloseSound : undefined}>
            {value && !listBox ? (
              <button
                type="button"
                className={styles.clearEntry}
                onClick={() => {
                  setOpen(false);
                  onClear();
                }}
              >
                × {clearLabel}
              </button>
            ) : null}
            {footer}
          </div>
        ) : null}
      </AnchoredPopover>
    </span>
  );
}
