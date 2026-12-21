/**
 * How a card shows a change (docs/history/dashboard-mobile-redesign-plan.md, phase 2): three per-device
 * preferences, kept in localStorage like the decimal separator and read through
 * `DisplayPreferencesContext`.
 *
 * - `changeDisplay`: the amount alone (`abs`), the % alone (`pct`), or both (`both`, the default).
 * - `shortAmounts`: how «both» writes an amount of a thousand or more in a currency without
 *   decimals (pesos): `m1` 1,2M · `m2` 1,22M (default) · `m3` 1,219M · `mm` 1,2 MM · `off` in full.
 * - `pctDecimals`: decimals of a % change (0, 1 — the default —, 2).
 */
export const CHANGE_DISPLAYS = ["abs", "pct", "both"] as const;
export type ChangeDisplay = (typeof CHANGE_DISPLAYS)[number];

export const SHORT_AMOUNT_FORMS = ["m1", "m2", "m3", "mm", "off"] as const;
export type ShortAmountForm = (typeof SHORT_AMOUNT_FORMS)[number];

export const PCT_DECIMALS = [0, 1, 2] as const;
export type PctDecimals = (typeof PCT_DECIMALS)[number];

export const CHANGE_DISPLAY_LS_KEY = "nw-tracker.changeDisplay";
export const SHORT_AMOUNTS_LS_KEY = "nw-tracker.shortAmounts";
export const PCT_DECIMALS_LS_KEY = "nw-tracker.pctDecimals";

export const DEFAULT_CHANGE_DISPLAY: ChangeDisplay = "both";
export const DEFAULT_SHORT_AMOUNTS: ShortAmountForm = "m2";
export const DEFAULT_PCT_DECIMALS: PctDecimals = 1;

export function isChangeDisplay(v: unknown): v is ChangeDisplay {
  return typeof v === "string" && (CHANGE_DISPLAYS as readonly string[]).includes(v);
}

export function isShortAmountForm(v: unknown): v is ShortAmountForm {
  return typeof v === "string" && (SHORT_AMOUNT_FORMS as readonly string[]).includes(v);
}

/** The stored text of a `pctDecimals` value ("0" | "1" | "2") as its number, else null. */
export function parsePctDecimals(v: string | null): PctDecimals | null {
  if (v === "0") return 0;
  if (v === "1") return 1;
  if (v === "2") return 2;
  return null;
}

function readStored(key: string): string | null {
  if (typeof window === "undefined") return null;
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function persist(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* ignore (private mode / node tests) */
  }
}

export function readInitialChangeDisplay(): ChangeDisplay {
  const v = readStored(CHANGE_DISPLAY_LS_KEY);
  return isChangeDisplay(v) ? v : DEFAULT_CHANGE_DISPLAY;
}

export function readInitialShortAmounts(): ShortAmountForm {
  const v = readStored(SHORT_AMOUNTS_LS_KEY);
  return isShortAmountForm(v) ? v : DEFAULT_SHORT_AMOUNTS;
}

export function readInitialPctDecimals(): PctDecimals {
  return parsePctDecimals(readStored(PCT_DECIMALS_LS_KEY)) ?? DEFAULT_PCT_DECIMALS;
}

export function persistChangeDisplay(v: ChangeDisplay): void {
  persist(CHANGE_DISPLAY_LS_KEY, v);
}

export function persistShortAmounts(v: ShortAmountForm): void {
  persist(SHORT_AMOUNTS_LS_KEY, v);
}

export function persistPctDecimals(v: PctDecimals): void {
  persist(PCT_DECIMALS_LS_KEY, String(v));
}
