import { parseNumberInput } from "./format";
import type { DecimalSeparator } from "./numberFormatPreference";

/**
 * The amount typed for an added reference line: a whole number above zero, read by the
 * decimal-separator setting. Null when the text is no such amount (empty included).
 */
export function parseReferenceAmount(text: string, separator?: DecimalSeparator): number | null {
  const parsed = parseNumberInput(text, separator);
  if (!parsed.ok || parsed.value == null) return null;
  return Number.isInteger(parsed.value) && parsed.value > 0 ? parsed.value : null;
}
