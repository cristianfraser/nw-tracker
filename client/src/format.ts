import type { ShortAmountForm } from "./changeDisplayPreference";
import i18n from "./i18n";
import {
  numberLocaleForSeparator,
  readInitialDecimalSeparator,
  type DecimalSeparator,
  type NumberLocale,
} from "./numberFormatPreference";

/**
 * Narrow / figure spaces from Intl — normalize for mono display. And a figure that rounds to zero
 * at the decimals it prints has no sign: Intl keeps the minus of the dust (−6e-18 → «-0,00»).
 */
function normalizeIntlNum(s: string): string {
  const text = s.replace(/\u202f|\u2007|\u00a0/g, " ").trim();
  return text.startsWith("-") && !/[1-9]/.test(text) ? text.slice(1) : text;
}

/**
 * One separator convention for every number in the app, regardless of the
 * currency displayed (see numberFormatPreference.ts). Module-level so plain
 * format helpers follow the toggle without threading React context; AppTree
 * consumes the display-preferences context, so a change re-renders the whole
 * tree and every render-time format call re-runs. Do not cache formatted
 * strings in useMemo/state without `decimalSeparator` in the deps — memoize
 * raw numbers and format at render time instead. Number inputs read typed
 * text with the same preference ({@link parseNumberInput}).
 */
let decimalSeparator: DecimalSeparator = readInitialDecimalSeparator();
let numberLocale: NumberLocale = numberLocaleForSeparator(decimalSeparator);

export function setDecimalSeparatorForFormatting(sep: DecimalSeparator): void {
  decimalSeparator = sep;
  numberLocale = numberLocaleForSeparator(sep);
}

const numFmtCache = new Map<string, Intl.NumberFormat>();

function numFmt(minFrac: number, maxFrac: number): Intl.NumberFormat {
  const key = `${numberLocale}|${minFrac}|${maxFrac}`;
  let f = numFmtCache.get(key);
  if (!f) {
    f = new Intl.NumberFormat(numberLocale, {
      minimumFractionDigits: minFrac,
      maximumFractionDigits: maxFrac,
    });
    numFmtCache.set(key, f);
  }
  return f;
}

/** Matches `@number-flow/react` `format` prop (subset of `Intl.NumberFormatOptions`). */
export const NUMBER_FLOW_INT_FORMAT = {
  minimumFractionDigits: 0,
  maximumFractionDigits: 0,
  signDisplay: "never",
} as const;

/** A currency code (lowercase ISO 4217 as the server loads it: `clp`, `usd`, `eur`, …). */
export type CurrencyDisplayUnit = string;

/**
 * `full` spells the currency out where there is room (desktop, cards, tables);
 * `bare` keeps only the symbol for space-constrained surfaces (mobile chart axes,
 * dashboard card values). Both come from the currency's one symbol ({@link currencySymbol}):
 * `bare` drops a letter qualifier in front of `$` (`US$` → `$`), so it can never drift per-surface.
 */
export type CurrencySymbolVariant = "full" | "bare";

/**
 * The symbols of the well-known currencies until `/api/currencies` has answered (any other prints
 * its ISO code): pesos and dollars as the app has always written them, the rest as they are
 * commonly written. The server's `currencies` rows win once loaded ({@link setCurrencyRegistry}).
 */
const CURRENCY_SYMBOLS: Readonly<Record<string, string>> = {
  clp: "$",
  usd: "US$",
  eur: "€",
  gbp: "£",
  jpy: "¥",
  cny: "CN¥",
  brl: "R$",
  mxn: "MX$",
  ars: "AR$",
  cad: "C$",
  aud: "A$",
  chf: "CHF ",
};

type CurrencyFormatInfo = {
  symbol: string;
  /** The decimals the currency is counted in (CLP 0, USD 2, UF 4). */
  minorDigits: number;
  /** The decimals a figure prints with (UF 2; else `minorDigits`). */
  displayDigits: number;
  /** The symbol goes after the figure («1.234,00 UF»). */
  symbolAfter: boolean;
};

/** The loaded currencies (`GET /api/currencies`), by code. */
const currencyRegistry = new Map<string, CurrencyFormatInfo>();

/** Records the server's currencies (symbol, digits, symbol side); formats read them from then on. */
export function setCurrencyRegistry(
  rows: readonly { code: string; symbol: string; minor_digits: number; display_digits: number; symbol_after: boolean }[]
): void {
  for (const r of rows) {
    currencyRegistry.set(r.code, {
      symbol: r.symbol,
      minorDigits: r.minor_digits,
      displayDigits: r.display_digits,
      symbolAfter: r.symbol_after,
    });
  }
}

/** How `code` prints: the registry's row, else the built-in symbol and the ISO minor digits. */
export function currencyFormatInfo(code: string): CurrencyFormatInfo {
  const known = currencyRegistry.get(code);
  if (known) return known;
  if (code === "clp") return { symbol: "$", minorDigits: 0, displayDigits: 0, symbolAfter: false }; // convention-ok: built-in rows until /api/currencies answers
  if (code === "usd") return { symbol: "US$", minorDigits: 2, displayDigits: 2, symbolAfter: false }; // convention-ok: built-in rows until /api/currencies answers
  if (code === "uf") return { symbol: "UF", minorDigits: 4, displayDigits: 2, symbolAfter: true }; // convention-ok: built-in rows until /api/currencies answers
  const iso = code.toUpperCase();
  let minorDigits: number;
  try {
    minorDigits =
      // Built from this one currency code, only to read its minor digits: nothing shared to hoist.
      // react-doctor-disable-next-line react-doctor/js-hoist-intl
      new Intl.NumberFormat("en", { style: "currency", currency: iso }).resolvedOptions().maximumFractionDigits ?? 2;
  } catch {
    throw new Error(`unknown currency ${code}`);
  }
  return { symbol: CURRENCY_SYMBOLS[code] ?? `${iso} `, minorDigits, displayDigits: minorDigits, symbolAfter: false };
}

/**
 * What goes before and after a figure in `code`, from its row: «$» before, or « UF» after (a
 * non-breaking space, so a line never splits the unit from its figure). `bare` drops a letter
 * qualifier on `$` ({@link currencySymbol}); a symbol written after the figure has none.
 */
export function currencySymbolParts(code: string, variant: CurrencySymbolVariant = "full"): { before: string; after: string } {
  const info = currencyFormatInfo(code);
  return info.symbolAfter ? { before: "", after: `\u00A0${info.symbol}` } : { before: currencySymbol(code, variant), after: "" };
}

/** `digits` (already formatted, unsigned) with `code`'s symbol on its side: «$1.234», «1.234,00 UF». */
function withCurrencySymbol(digits: string, code: string): string {
  const { before, after } = currencySymbolParts(code);
  return `${before}${digits}${after}`;
}

/** `code`'s symbol: `full` as written (`US$`, `€`), `bare` without a letter qualifier on `$` (`$`). */
export function currencySymbol(code: string, variant: CurrencySymbolVariant = "full"): string {
  const full = currencyFormatInfo(code).symbol;
  return variant === "bare" ? full.replace(/^[A-Z]+\$$/, "$") : full;
}

/** Grouped digits with up to 2 fraction digits; trailing zeros omitted (e.g. `902`, `40,41`). */
export function formatGroupedDecimalTrimmed(n: number): string {
  if (!Number.isFinite(n)) return "—";
  return normalizeIntlNum(numFmt(0, 2).format(n));
}

/**
 * Grouped digits with every fraction digit the number has (a spreadsheet cell's raw value:
 * `1234.5678` → `1.234,5678`), nothing rounded to a currency's digits.
 */
export function formatGroupedDecimalExact(n: number): string {
  if (!Number.isFinite(n)) return "—";
  // `Intl.NumberFormat` takes at most 100 fraction digits; `n + 0` prints -0 as 0.
  const frac = Math.min(100, plainDecimalString(Math.abs(n)).split(".")[1]?.length ?? 0);
  return normalizeIntlNum(numFmt(frac, frac).format(n + 0));
}

/** Grouped digits with a fixed fraction-digit range in the active separator convention. */
export function formatGroupedDecimal(n: number, minFrac: number, maxFrac = minFrac): string {
  if (!Number.isFinite(n)) return "—";
  return normalizeIntlNum(numFmt(minFrac, maxFrac).format(n));
}

/**
 * Currency display string, whole units (pesos, dollars, euros alike: `US$1.234`); the cents are
 * {@link formatCurrencyFine}. Negatives use accounting parentheses: `$-1` → `($1)`.
 * No leading `+` on positives.
 */
export function formatCurrency(n: number, unit: CurrencyDisplayUnit = "clp"): string {
  if (!Number.isFinite(n)) return "—";
  const rounded = Math.round(n);
  const abs = Math.abs(rounded);
  const body = withCurrencySymbol(normalizeIntlNum(numFmt(0, 0).format(abs)), unit);
  if (rounded < 0) return `(${body})`;
  return body;
}

/** How many decimals a money figure prints with (`formatMoney`, `formatCurrencyFine`). */
export type MoneyFormatOptions = {
  /**
   * `display` (default): the currency's display digits (UF 2, pesos 0, dollars 2). `full`: up to the
   * digits the currency is counted in (UF 4: a cuota's parts), trailing zeros past the display digits
   * dropped.
   */
  precision?: "display" | "full";
  /** A fixed number of decimals instead, for a figure finer than its currency's coin (the UF in pesos: 2). */
  digits?: number;
};

function moneyFractionDigits(code: string, opts: MoneyFormatOptions | undefined): [min: number, max: number] {
  if (opts?.digits != null) return [opts.digits, opts.digits];
  const info = currencyFormatInfo(code);
  if (opts?.precision === "full") return [info.displayDigits, Math.max(info.displayDigits, info.minorDigits)];
  return [info.displayDigits, info.displayDigits];
}

/** `code` with its display digits (`US$1.234,50`, `€12,50`, `1.234,00 UF`; pesos whole). Negatives in parentheses. */
export function formatCurrencyFine(n: number, code: string, opts?: MoneyFormatOptions): string {
  if (!Number.isFinite(n)) return "—";
  const [minFrac, maxFrac] = moneyFractionDigits(code, opts);
  const digits = normalizeIntlNum(numFmt(minFrac, maxFrac).format(Math.abs(n)));
  const body = withCurrencySymbol(digits, code);
  // The parentheses are the minus sign: none on a figure that prints as zero.
  if (n < 0 && /[1-9]/.test(digits)) return `(${body})`;
  return body;
}

/** Whole pesos: `$` + grouped thousands (e.g. `$9x.xxx.xxx`; negative `($1.234)`). */
export function formatClp(n: number): string {
  return formatMoney({ value: n, currency: "clp" }); // convention-ok: the named peso formatter, for figures pesos by nature (formatNative.ts)
}

/** Whole USD: `US$` + grouped thousands (e.g. `US$1xx.xxx`; negative `(US$1.234)`). */
export function formatUsd(n: number): string {
  return formatMoney({ value: n, currency: "usd" }, { digits: 0 }); // convention-ok: the named dollar formatter, for figures dollars by nature (formatNative.ts)
}

/**
 * Short-notation money for space-constrained surfaces — today the mobile chart Y axes
 * ({@link import("./components/charts/chartLayout").moneyYAxisProps}). Two things shrink at
 * once: the magnitude (`$10.000.000` → `$10M`) and the symbol, which drops to its `bare`
 * form so a USD axis reads `$350k`, not `US$xxxk` (the CLP/USD toolbar toggle carries the
 * unit on those screens).
 *
 * Thresholds: below 1.000 stays whole (`$950`); 1.000–9xx.xxx → `k`; 1M and up → `M` all
 * the way (`$1.400M`) — one suffix per magnitude keeps an axis unambiguous at 11px, where
 * `M` next to `MM` reads as a typo. Mantissa carries 1 decimal below 100 and none above
 * (`$2,xx M`, `$350k`), trailing zeros trimmed, separator per the app-wide convention.
 * Negatives keep the accounting parentheses every other money surface uses: `($5M)`.
 *
 * `step` is the distance between an axis's ticks: a step finer than the rule's decimals adds the
 * ones it needs, so neighbouring ticks never print alike (`$250M`, `$250,5M`, `$251M`).
 *
 * NOT `Intl` `notation: "compact"`: es-CL renders locale words there (`10 M`, `350 mil`),
 * which breaks both the bilingual contract and the separator convention.
 */
export function formatCompactMoney(n: number, unit: CurrencyDisplayUnit, step?: number): string {
  if (!Number.isFinite(n)) return "—";
  const rounded = Math.round(n);
  const abs = Math.abs(rounded);
  const { before, after } = currencySymbolParts(unit, "bare");
  const { mantissa, suffix, frac } = compactMagnitude(abs, step);
  const body = `${before}${normalizeIntlNum(numFmt(0, frac).format(mantissa))}${suffix}${after}`;
  return rounded < 0 ? `(${body})` : body;
}

/** Magnitude split for {@link formatCompactMoney}; `frac` is the max (trimmed) decimal count. */
function compactMagnitude(abs: number, step?: number): { mantissa: number; suffix: string; frac: number } {
  const stepDecimals = (scale: number) => (step ? Math.max(0, Math.ceil(-Math.log10(step / scale) - 1e-9)) : 0);
  return magnitudeBand(
    abs,
    (thousands) => Math.max(thousands >= 100 ? 0 : 1, stepDecimals(1_000)),
    (millions) => Math.max(millions >= 100 ? 0 : 1, stepDecimals(1_000_000))
  );
}

/**
 * `abs` as a mantissa in its band (none under a thousand, «k», «M»), with the decimals each band's
 * rule gives. A thousands figure that rounds to 1.000k is promoted to the M band: «1.000k» would
 * be a lie about the magnitude.
 */
function magnitudeBand(
  abs: number,
  thousandsFrac: (thousands: number) => number,
  millionsFrac: (millions: number) => number
): { mantissa: number; suffix: "" | "k" | "M"; frac: number } {
  if (abs < 1_000) return { mantissa: abs, suffix: "", frac: 0 };
  if (abs < 1_000_000) {
    const thousands = abs / 1_000;
    const frac = thousandsFrac(thousands);
    if (roundTo(thousands, frac) < 1_000) return { mantissa: thousands, suffix: "k", frac };
  }
  const millions = abs / 1_000_000;
  return { mantissa: millions, suffix: "M", frac: millionsFrac(millions) };
}

/** Decimals of the M band per short form (`changeDisplayPreference.ts`); thousands are whole. */
const SHORT_FORM_MILLION_DECIMALS: Record<Exclude<ShortAmountForm, "off">, number> = {
  m1: 1,
  m2: 2,
  m3: 3,
  mm: 1,
};

/**
 * A change written short, for NumberFlow (no sign, no currency; ▲▼ and colour give the
 * direction): «1,22M» — or with the Chilean `mm` form «1,2 MM». Null when the change stays in
 * full: the form is `off`, the amount is under a million (it fits a card whole), or the currency prints decimals (dollars, euros: their changes are short
 * already). Only a currency without decimals — pesos — reaches millions in a card's change.
 */
export function shortChangeNumberFlowParts(
  n: number,
  unit: CurrencyDisplayUnit,
  form: ShortAmountForm
): {
  value: number;
  suffix: string;
  locales: string;
  format: { minimumFractionDigits: number; maximumFractionDigits: number; signDisplay: "never" };
} | null {
  if (form === "off" || !Number.isFinite(n)) return null;
  if (currencyFormatInfo(unit).displayDigits > 0) return null;
  const abs = Math.abs(Math.round(n));
  // Under a million the change fits a card whole, so only millions go short.
  if (abs < 1_000_000) return null;
  const band = magnitudeBand(abs, () => 0, () => SHORT_FORM_MILLION_DECIMALS[form]);
  const suffix = form === "mm" ? "\u00A0MM" : band.suffix;
  return {
    value: roundTo(band.mantissa, band.frac),
    suffix,
    locales: numberLocale,
    format: { minimumFractionDigits: band.frac, maximumFractionDigits: band.frac, signDisplay: "never" },
  };
}

/**
 * {@link shortChangeNumberFlowParts} as text, unsigned («1,22M»); null when the change stays in
 * full. For a label (the settings' samples); a card's figure rolls through NumberFlow.
 */
export function formatShortChange(n: number, unit: CurrencyDisplayUnit, form: ShortAmountForm): string | null {
  const parts = shortChangeNumberFlowParts(n, unit, form);
  if (!parts) return null;
  const { minimumFractionDigits, maximumFractionDigits } = parts.format;
  return `${normalizeIntlNum(numFmt(minimumFractionDigits, maximumFractionDigits).format(parts.value))}${parts.suffix}`;
}

/**
 * A change's % for NumberFlow from the server's FRACTION (0,0045 → «0,5%» at one decimal), with
 * no sign: the chip's colour (and ▲▼ where it stands alone) gives the direction.
 */
export function pctChangeNumberFlowParts(fraction: number, decimals: number) {
  return plainPercentNumberFlowParts(fraction * 100, decimals);
}

function roundTo(n: number, frac: number): number {
  const factor = 10 ** frac;
  return Math.round(n * factor) / factor;
}

/**
 * Adaptive USD decimals for summary-card values: keep ≥4 significant digits capped
 * at cents — |n| < 100 → 2, < 1.000 → 1, ≥ 1.000 → 0. The big main balance adapts
 * per value and always prints its band's decimals (55,00; 42,40), so a figure keeps its width as
 * it changes; the zeros that only pad it are drawn muted ({@link cardValueFractionPadding}). A card's sub-balance
 * list and its red/green delta pair each share the LEAST adaptive decimals of their
 * group ({@link minAdaptiveUsdFractionDigits} — the largest amount's precision wins).
 * Everything else (flows, tables, charts, title deltas) keeps fixed 0/2-decimal USD.
 */
export function adaptiveUsdFractionDigits(abs: number): 0 | 1 | 2 {
  if (abs < 100) return 2;
  if (abs < 1000) return 1;
  return 0;
}

/** Round to the adaptive USD precision (see {@link adaptiveUsdFractionDigits}). */
export function roundUsdAdaptive(n: number): number {
  const factor = 10 ** adaptiveUsdFractionDigits(Math.abs(n));
  return Math.round(n * factor) / factor;
}

/**
 * Least adaptive decimals across a card's USD values (sub-balances, or the two
 * red/green deltas) — the largest amount's precision caps the whole group so big
 * numbers stay clean and small siblings follow.
 */
export function minAdaptiveUsdFractionDigits(values: Array<number | null | undefined>): 0 | 1 | 2 {
  let fd: 0 | 1 | 2 = 2;
  let any = false;
  for (const v of values) {
    if (v == null || !Number.isFinite(v)) continue;
    any = true;
    const band = adaptiveUsdFractionDigits(Math.abs(v));
    if (band < fd) fd = band;
  }
  return any ? fd : 0;
}

/** CC expense line: CLP with optional original USD in parentheses. */
/** Pesos with dollars beside them (`$13.881 (US$15,00)`): an import preview's movement legs. */
export function formatCcExpenseLineAmount(amountClp: number, amountUsd: number | null | undefined): string {
  const clp = formatClp(amountClp);
  if (amountUsd == null || !Number.isFinite(amountUsd) || amountUsd === 0) return clp;
  return `${clp} (${formatUsdFine(amountUsd)})`;
}

/**
 * An amount in its own currency (lowercase ISO 4217): pesos whole, dollars with cents, any other
 * currency with its own minor digits and its symbol (`€12,50`), else its code (`PEN 12,50`).
 * Negatives in parentheses.
 */
export function formatMoney(m: { value: number; currency: string }, opts?: MoneyFormatOptions): string {
  // A whole-unit figure rounds before it takes its sign (−0,4 is «$0», not «($0)»).
  if (moneyFractionDigits(m.currency, opts)[1] === 0) return formatCurrency(m.value, m.currency);
  return formatCurrencyFine(m.value, m.currency, opts);
}

/** The parts of a line's amount: its own currency, and its value in the display unit when that is another currency. */
export function lineAmountParts(
  line: { amount: { value: number; currency: string }; converted: { value: number; currency: string; rate_source: string } | null },
  unit: string
): { own: string; converted: { text: string; live: boolean } | null } {
  const own = formatMoney(line.amount);
  if (line.amount.currency === unit) return { own, converted: null };
  const v = line.converted;
  if (!v || v.currency !== unit) return { own, converted: null };
  return { own, converted: { text: formatMoney({ value: v.value, currency: unit }), live: v.rate_source === "live" } };
}

/**
 * An expense line's amount: in its own currency, and its value in the display unit beside it when
 * the unit is another currency («US$13,30 ($13.083)», «$12.345 (US$12,70)»); «≈» marks a value at
 * today's rate (a facturación not paid yet). The line's money is the server's (`amount`, `converted`).
 */
export function formatLineAmount(
  line: { amount: { value: number; currency: string }; converted: { value: number; currency: string; rate_source: string } | null },
  unit: string
): string {
  const parts = lineAmountParts(line, unit);
  if (!parts.converted) return parts.own;
  return `${parts.own} (${parts.converted.live ? "≈ " : ""}${parts.converted.text})`;
}

/** USD with cents — still prefixed `US$`; negatives `(US$1,234.56)`. */
export function formatUsdFine(n: number): string {
  return formatMoney({ value: n, currency: "usd" }); // convention-ok: the named dollar formatter, for figures dollars by nature (formatNative.ts)
}

/** Percent (value already ×100) with fixed decimals in the active separator convention (e.g. `12,34%`). */
export function formatPct(n: number | null | undefined, frac = 2): string {
  if (n == null || !Number.isFinite(n)) return "—";
  return `${normalizeIntlNum(numFmt(frac, frac).format(n))}%`;
}

/**
 * A return in a tight cell (the watchlist heat grid): signed, one decimal below 100 %, whole from
 * 100 %, and from 1.000 % the multiple it ended at («×108» for +10.654 %). Every step is decided
 * on the figure as rounded, so 99,96 % reads «+100%» and 999,6 % «×11». `sign` is the shown
 * figure's: a change that rounds to zero is 0, whichever side of zero it fell on.
 */
export function formatPctCompactParts(n: number): { text: string; sign: -1 | 0 | 1 } {
  if (!Number.isFinite(n)) throw new Error(`formatPctCompactParts: not a number (${n})`);
  const abs = Math.abs(n);
  if (n >= 999.5) return { text: `×${formatGroupedDecimal(1 + n / 100, 0)}`, sign: 1 };
  const frac = abs >= 99.95 ? 0 : 1;
  const scale = 10 ** frac;
  const rounded = Math.round(abs * scale) / scale;
  const text = formatPct(rounded, frac);
  if (rounded === 0) return { text, sign: 0 };
  return n > 0 ? { text: `+${text}`, sign: 1 } : { text: `-${text}`, sign: -1 };
}

/** Props for {@link https://number-flow.barvian.me/ NumberFlow} currency (no `+`/`-` digit; negatives via parens). */
export function accountingCurrencyNumberFlowParts(
  n: number,
  unit: CurrencyDisplayUnit,
  /** Dashboard card values pass `"bare"` — `$` for both CLP and USD. */
  variant: CurrencySymbolVariant = "full"
): {
  value: number;
  prefix: string;
  suffix: string;
  locales: string;
  format: typeof NUMBER_FLOW_INT_FORMAT;
} {
  const rounded = Math.round(n);
  const abs = Math.abs(rounded);
  const { before, after } = currencySymbolParts(unit, variant);
  if (rounded < 0) {
    return {
      value: abs,
      prefix: `(${before}`,
      suffix: `${after})`,
      locales: numberLocale,
      format: NUMBER_FLOW_INT_FORMAT,
    };
  }
  return {
    value: abs,
    prefix: before,
    suffix: after,
    locales: numberLocale,
    format: NUMBER_FLOW_INT_FORMAT,
  };
}

type AdaptiveNumberFlowParts = {
  value: number;
  prefix: string;
  suffix: string;
  locales: string;
  format: { minimumFractionDigits: number; maximumFractionDigits: number; signDisplay: "never" };
};

/** Whether a currency's card values adapt their decimals to the magnitude (it has minor units). */
export function currencyHasAdaptiveCardDecimals(code: string): boolean {
  return currencyFormatInfo(code).minorDigits > 0;
}

/** A card value in `code` rounded to what its card shows: whole for a currency without minor units, else adaptive (or `fixedFractionDigits`). */
export function roundCardValue(n: number, code: string, fixedFractionDigits?: 0 | 1 | 2): number {
  if (!currencyHasAdaptiveCardDecimals(code)) return Math.round(n);
  if (fixedFractionDigits != null) {
    const factor = 10 ** fixedFractionDigits;
    return Math.round(n * factor) / factor;
  }
  return roundUsdAdaptive(n);
}

/**
 * Card-value parts in any currency: a currency without minor units (pesos) keeps
 * {@link accountingCurrencyNumberFlowParts}; one with them adapts its decimals like dollars
 * ({@link adaptiveUsdFractionDigits}), or pins `fixedFractionDigits`.
 */
export function adaptiveAccountingNumberFlowParts(
  n: number,
  code: string,
  variant: CurrencySymbolVariant = "full",
  fixedFractionDigits?: 0 | 1 | 2
): AdaptiveNumberFlowParts {
  if (!currencyHasAdaptiveCardDecimals(code)) return accountingCurrencyNumberFlowParts(n, code, variant);
  const fd = fixedFractionDigits ?? adaptiveUsdFractionDigits(Math.abs(n));
  const factor = 10 ** fd;
  const rounded = Math.round(n * factor) / factor;
  const abs = Math.abs(rounded);
  const { before, after } = currencySymbolParts(code, variant);
  // Every decimal of the band is printed, trailing zeros too (55,00; 42,40): a figure that only
  // dropped its cents would shift by three characters. The padding zeros are drawn muted
  // (`cardValueFractionPadding`, DashboardCardValue).
  const format = {
    minimumFractionDigits: fd,
    maximumFractionDigits: fd,
    signDisplay: "never",
  } as const;
  if (rounded < 0) {
    return { value: abs, prefix: `(${before}`, suffix: `${after})`, locales: numberLocale, format };
  }
  return { value: abs, prefix: before, suffix: after, locales: numberLocale, format };
}

/**
 * How a card value's decimals read (see {@link adaptiveAccountingNumberFlowParts}): how many it
 * prints and how many of them are trailing zeros that only pad it (55,00 → 2; 42,40 → 1;
 * 42,41 → 0). A currency without minor units prints none.
 */
export function cardValueFractionPadding(
  n: number,
  code: string,
  fixedFractionDigits?: 0 | 1 | 2
): { fractionDigits: 0 | 1 | 2; padding: number } {
  if (!currencyHasAdaptiveCardDecimals(code)) return { fractionDigits: 0, padding: 0 };
  const fd = fixedFractionDigits ?? adaptiveUsdFractionDigits(Math.abs(n));
  let scaled = Math.round(Math.abs(n) * 10 ** fd);
  let padding = 0;
  while (padding < fd && scaled % 10 === 0) {
    padding++;
    scaled /= 10;
  }
  return { fractionDigits: fd, padding };
}

/** Plain percent for NumberFlow (no sign) — direction via ▲/▼; suffix `%`. */
export function plainPercentNumberFlowParts(
  n: number,
  fractionDigits = 2
): {
  value: number;
  suffix: string;
  locales: string;
  format: { minimumFractionDigits: number; maximumFractionDigits: number; signDisplay: "never" };
} {
  const fd = Math.max(0, Math.min(4, Math.trunc(fractionDigits)));
  const factor = 10 ** fd;
  return {
    value: Math.abs(Math.round(n * factor) / factor),
    suffix: "%",
    locales: numberLocale,
    format: {
      minimumFractionDigits: fd,
      maximumFractionDigits: fd,
      signDisplay: "never",
    },
  };
}

/** Plain grouped amount for NumberFlow (no sign, no currency) — use color/icon for direction. */
export function plainNumberFlowParts(
  n: number,
  fractionDigits = 0
): {
  value: number;
  locales: string;
  format: { minimumFractionDigits: number; maximumFractionDigits: number; signDisplay: "never" };
} {
  const fd = Math.max(0, Math.min(8, Math.trunc(fractionDigits)));
  const factor = 10 ** fd;
  return {
    value: Math.abs(Math.round(n * factor) / factor),
    locales: numberLocale,
    format: {
      minimumFractionDigits: fd,
      maximumFractionDigits: fd,
      signDisplay: "never",
    },
  };
}

/** ETF shares, crypto coin units or option contracts (whole, signed — a short position is negative); no currency symbol. */
export function formatInstrumentUnits(n: number, kind: "shares" | "coin" | "contracts") {
  const max = kind === "coin" ? 8 : kind === "contracts" ? 0 : 6;
  return normalizeIntlNum(numFmt(0, max).format(n));
}

/**
 * Units as a short mark beside an amount («34,5» shares): one decimal, or, below one unit, two
 * significant digits (a coin's «0,071»), so a small count never reads as zero.
 */
export function formatUnitsShort(n: number): string {
  if (Math.abs(n) >= 1) return normalizeIntlNum(numFmt(0, 1).format(n));
  const digits = n === 0 ? 0 : Math.min(8, Math.max(1, 1 - Math.floor(Math.log10(Math.abs(n)))));
  return normalizeIntlNum(numFmt(0, digits).format(n));
}

/** Returns `fmt(value)` when value is a finite number, otherwise `"—"`. */
export function formatOrDash(value: number | null | undefined, fmt: (n: number) => string): string {
  return value != null && Number.isFinite(value) ? fmt(value) : "—";
}

/**
 * Outcome of reading a number typed into a form field ({@link parseNumberInput}): `value` is
 * null for an empty field; `message` is the localized reason a non-empty field isn't a number.
 */
export type NumberInputResult =
  | { ok: true; value: number | null }
  | { ok: false; message: string };

/** Thousands grouped with `mark`: 1–3 leading digits (no leading zero), then `mark` + 3 digits, repeated. */
const GROUPED_INTEGER: Record<"." | ",", RegExp> = {
  ".": /^[1-9]\d{0,2}(?:\.\d{3})+$/,
  ",": /^[1-9]\d{0,2}(?:,\d{3})+$/,
};

/**
 * The one parser behind every number field (amounts, units, rates, counts), so «1.500» means
 * the same in every form. A number that can only be read one way is read that way — «1500,5»,
 * «1.5», «1.500.000», «1,234.56», «1.234,56». Only an input that fits both conventions — a single
 * mark followed by exactly three digits, «1.500» / «1,500» — is settled by the decimal-separator
 * preference: 1500 when the mark is the thousands separator, 1.5 when it is the decimal mark.
 * Anything else (letters, inner spaces, a repeated decimal mark, a broken group such as
 * «1.50.000» or «1,2,3») is rejected with a message naming both marks. A leading `-` is read;
 * each form keeps its own sign, integer and range rules on the value. `separator` defaults to
 * the active preference (tests pass it explicitly).
 */
export function parseNumberInput(
  raw: string,
  separator: DecimalSeparator = decimalSeparator
): NumberInputResult {
  const text = raw.trim();
  if (text === "") return { ok: true, value: null };
  const value = readNumberText(text, separator);
  if (value == null) return { ok: false, message: numberInputErrorMessage(text, separator) };
  return { ok: true, value };
}

/**
 * Whether `value` (a typed amount) is a whole number of coins of a currency counted in
 * `minorDigits` (0 pesos, 2 cents). Read on the decimal digits, never `value × 10ⁿ` compared with
 * its rounding: 19,99 × 100 is 1998,9999999999998 in floating point, which refused a typed 19,99.
 */
export function amountFitsCoin(value: number, minorDigits: number): boolean {
  return Number(value.toFixed(minorDigits)) === value;
}

/** {@link parseNumberInput} for submit paths: the value (null when empty), or throws the message. */
export function parseNumberInputOrThrow(raw: string): number | null {
  const parsed = parseNumberInput(raw);
  if (!parsed.ok) throw new Error(parsed.message);
  return parsed.value;
}

/** Grammar of {@link parseNumberInput} on trimmed, non-empty text; null = malformed. */
function readNumberText(text: string, separator: DecimalSeparator): number | null {
  const negative = text.startsWith("-");
  const body = negative ? text.slice(1) : text;
  if (!/^[\d.,]+$/.test(body) || !/\d/.test(body)) return null;
  const decimalMark = separator === "period" ? "." : ",";
  const lastDot = body.lastIndexOf(".");
  const lastComma = body.lastIndexOf(",");
  let integerDigits: string;
  let fractionDigits = "";
  if (lastDot === -1 && lastComma === -1) {
    integerDigits = body;
  } else if (lastDot !== -1 && lastComma !== -1) {
    // Both marks: the later one is the decimal point (once), the other groups thousands.
    const point = lastDot > lastComma ? "." : ",";
    const group = point === "." ? "," : ".";
    const at = body.indexOf(point);
    if (at !== body.lastIndexOf(point)) return null;
    const head = body.slice(0, at);
    fractionDigits = body.slice(at + 1);
    if (!/^\d+$/.test(fractionDigits) || !GROUPED_INTEGER[group].test(head)) return null;
    integerDigits = head.split(group).join("");
  } else {
    const mark = lastDot !== -1 ? "." : ",";
    const parts = body.split(mark);
    if (parts.length > 2) {
      // A repeated mark can only group thousands.
      if (!GROUPED_INTEGER[mark].test(body)) return null;
      integerDigits = parts.join("");
    } else {
      const [head, tail] = parts as [string, string];
      if (!/^\d+$/.test(tail)) return null;
      const fitsGrouping = /^[1-9]\d{0,2}$/.test(head) && tail.length === 3;
      if (fitsGrouping && mark !== decimalMark) {
        integerDigits = head + tail;
      } else {
        integerDigits = head === "" ? "0" : head;
        fractionDigits = tail;
      }
    }
  }
  const n = Number(fractionDigits ? `${integerDigits}.${fractionDigits}` : integerDigits);
  if (!Number.isFinite(n)) return null;
  const value = negative ? -n : n;
  return value === 0 ? 0 : value;
}

function numberInputErrorMessage(text: string, separator: DecimalSeparator): string {
  const decimal = separator === "period" ? "." : ",";
  const group = separator === "period" ? "," : ".";
  return i18n.t("common.numberInvalid", {
    value: text,
    decimal,
    group,
    example: `1${group}234${decimal}56`,
  });
}

/**
 * A number as a form field's text (prefills, example placeholders): the active decimal mark,
 * no thousands grouping, every digit — the form {@link parseNumberInput} reads back exactly.
 */
export function formatNumberInput(n: number): string {
  if (!Number.isFinite(n)) throw new Error(`formatNumberInput: not a finite number (${n})`);
  const plain = plainDecimalString(n);
  return decimalSeparator === "comma" ? plain.replace(".", ",") : plain;
}

/** `String(n)` spelled without exponent notation (1.5e-7 → "0.00000015"). */
function plainDecimalString(n: number): string {
  const s = String(n);
  const m = /^(-?)(\d+)(?:\.(\d+))?e([+-]\d+)$/.exec(s);
  if (!m) return s;
  const [, sign, int, frac = "", exp] = m;
  if (int === undefined || exp === undefined) throw new Error(`plainDecimalString: unreadable number ${s}`);
  const digits = `${int}${frac}`;
  const point = int.length + Number(exp);
  if (point <= 0) return `${sign}0.${"0".repeat(-point)}${digits}`;
  if (point >= digits.length) return `${sign}${digits}${"0".repeat(point - digits.length)}`;
  return `${sign}${digits.slice(0, point)}.${digits.slice(point)}`;
}
