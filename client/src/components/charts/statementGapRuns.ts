import { addCalendarMonths, monthEndUtcYmd } from "../../calendarMonth";
import type { StatementGapSpanDto } from "nw-tracker-contracts/dto/creditCard";

export type ChartGrain = "day" | "month" | "year";

/** Whether the last day of `month` lies in one of `spans`. */
export function monthEndInSpans(month: string, spans: readonly StatementGapSpanDto[]): boolean {
  const day = monthEndUtcYmd(month);
  return spans.some((s) => s.from <= day && day <= s.to);
}

/** Whether the point drawn at `key` (a day, a month or a year's bucket) lies in `span`: a month's point is its last day's, a year holds any of its months'. */
function pointInSpan(key: string, grain: ChartGrain, span: StatementGapSpanDto): boolean {
  if (grain === "day") return span.from <= key && key <= span.to;
  const inSpan = (month: string) => monthEndInSpans(month, [span]);
  if (grain === "month") return inSpan(key.slice(0, 7));
  return Array.from({ length: 12 }, (_, i) => addCalendarMonths(`${key.slice(0, 4)}-01`, i)).some(inSpan);
}

/**
 * The runs of a chart's points inside `spans`, as the first and last category of each. `between`: on an axis of
 * points and no bands a run reaches the known point on either side, or one point would have no width.
 */
export function statementGapRuns(
  keys: readonly string[],
  spans: readonly StatementGapSpanDto[],
  grain: ChartGrain,
  between = false
): { x1: string; x2: string }[] {
  const runs: { start: number; end: number }[] = [];
  keys.forEach((key, i) => {
    if (!spans.some((s) => pointInSpan(key, grain, s))) return;
    const last = runs.at(-1);
    if (last?.end === i - 1) last.end = i;
    else runs.push({ start: i, end: i });
  });
  const pad = between ? 1 : 0;
  return runs.map((r) => ({ x1: keys[Math.max(0, r.start - pad)]!, x2: keys[Math.min(keys.length - 1, r.end + pad)]! }));
}
