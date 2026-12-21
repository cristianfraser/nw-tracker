export type FxConversionWarningCode =
  | "buy_rate_missing"
  | "sell_rate_missing"
  | "reference_rate";

export type FxConversionWarning = {
  code: FxConversionWarningCode;
  date: string;
  context?: string;
};

/** By code, date and context: a warning is kept once, however often a build raises it. */
const active = new Map<string, FxConversionWarning>();

export function clearFxConversionWarnings(): void {
  active.clear();
}

export function recordFxConversionWarning(w: FxConversionWarning): void {
  const key = `${w.code}|${w.date}|${w.context ?? ""}`;
  if (!active.has(key)) active.set(key, w);
}

export function takeFxConversionWarnings(): FxConversionWarning[] {
  return [...active.values()];
}
