import type { NavCardUpcomingDue } from "./types";

/** How many pay-by days the note lists after the count («· 2 / 8 / 9»). */
export const CARD_DUE_DAYS_LISTED = 3;

type Translate = (key: string, opts?: Record<string, unknown>) => string;

/**
 * The credit-card note from the server's `upcoming_due` (earliest first, `days_until` from Chile
 * today): «due in 14 days · 2 / 8 / 9» — the earliest payment's distance, then the day of the month
 * of the next few —, «due today · …», or «overdue by 3 days · …» (`overdue`: drawn in the
 * negative colour). Null when nothing is owed. No date arithmetic: the days are the server's.
 */
export function cardDueNote(due: readonly NavCardUpcomingDue[] | undefined, t: Translate): { text: string; overdue: boolean } | null {
  const first = due?.[0];
  if (!due || !first) return null;
  const n = Math.abs(first.days_until);
  const lead = first.overdue
    ? n === 1
      ? t("dashboard.cardDue.overdueOneDay")
      : t("dashboard.cardDue.overdueDays", { n })
    : n === 0
      ? t("dashboard.cardDue.today")
      : n === 1
        ? t("dashboard.cardDue.inOneDay")
        : t("dashboard.cardDue.inDays", { n });
  const days = due.slice(0, CARD_DUE_DAYS_LISTED).map((d) => {
    const m = /^\d{4}-\d{2}-(\d{2})$/.exec(d.due_iso);
    if (!m?.[1]) throw new Error(`cardDueNote: not an ISO day: ${d.due_iso}`);
    return String(Number(m[1]));
  });
  return { text: `${lead} · ${days.join(" / ")}`, overdue: first.overdue };
}
