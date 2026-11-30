import type { CcGroupLanesResponse } from "../types";
import type { DisplayUnit } from "../queries/keys";

/** The lanes' frame while the first payload loads: the head and an empty total row in the display unit, dimmed. */
export function emptyCcGroupLanes(unit: DisplayUnit): CcGroupLanesResponse {
  return {
    unit,
    today_iso: "",
    axis: { start_iso: "", end_iso: "", days: 1, today_share: 0, ticks: [] },
    total: { owed: [], owed_total: 0, cuotas_ahead: 0, cupo: null, next_payment: null },
    cards: [],
    upcoming_months: [],
  };
}
