/**
 * The levels a chart draws as reference lines: the app's own milestones, then the person's added
 * ones (`chart_reference_lines`). Each is an amount in a currency; the payload builders convert it
 * into the request's unit day by day.
 */
import type { ChartReferenceLinesResponse } from "nw-tracker-contracts/dto/referenceLines";
import type { ChartReferenceLineCreate, ChartReferenceSurface } from "nw-tracker-contracts/requests/referenceLines";
import { db } from "./db.js";
import { dbStateMemo } from "./dbStateMemo.js";
import { coreCurrencyCodes, fromMinorIn, toMinorIn } from "./displayUnits.js";
import { InputError } from "./inputError.js";

const DEFAULT_LEVELS: Record<ChartReferenceSurface, readonly { amount: number; currency: string }[]> = {
  "home.net_worth": [50_000, 100_000, 250_000, 500_000].map((amount) => ({ amount, currency: "usd" })),
};

export type ChartReferenceLevel = {
  /** The key of the level's value on each chart point. */
  dataKey: string;
  amount: number;
  currency: string;
  /** The added line's row; null for the app's own. */
  customId: number | null;
};

function selectCustom(surface: ChartReferenceSurface): ChartReferenceLinesResponse["custom"] {
  const rows = db
    .prepare(`SELECT id, currency, amount_minor FROM chart_reference_lines WHERE surface = ? ORDER BY id`)
    .all(surface) as { id: number; currency: string; amount_minor: number }[];
  return rows.map((r) => ({ id: r.id, currency: r.currency, amount: fromMinorIn(r.amount_minor, r.currency) }));
}

/** Every level of `surface`, the app's own first. Memoized until the database changes: read per chart day. */
export function chartReferenceLevels(surface: ChartReferenceSurface): readonly ChartReferenceLevel[] {
  return dbStateMemo("chart_reference_lines|levels", surface, () => [
    ...DEFAULT_LEVELS[surface].map((l) => ({ ...l, dataKey: `${l.currency}_${l.amount / 1000}k`, customId: null })),
    ...selectCustom(surface).map((l) => ({
      amount: l.amount,
      currency: l.currency,
      dataKey: `custom_ref_${l.id}`,
      customId: l.id,
    })),
  ]);
}

export function listChartReferenceLines(surface: ChartReferenceSurface): ChartReferenceLinesResponse {
  return { surface, defaults: [...DEFAULT_LEVELS[surface]], custom: selectCustom(surface) };
}

export function createChartReferenceLine({ surface, amount, currency }: ChartReferenceLineCreate): void {
  if (!coreCurrencyCodes().includes(currency)) {
    throw new InputError(`currency ${currency} is not a loaded currency (${coreCurrencyCodes().join(", ")})`);
  }
  const same = (l: { amount: number; currency: string }) => l.amount === amount && l.currency === currency;
  if (DEFAULT_LEVELS[surface].some(same) || selectCustom(surface).some(same)) {
    throw new InputError("that reference line is already drawn");
  }
  db.prepare(`INSERT INTO chart_reference_lines (surface, currency, amount_minor) VALUES (?, ?, ?)`).run(
    surface,
    currency,
    toMinorIn(amount, currency)
  );
}

/** False when there is no such line. */
export function deleteChartReferenceLine(id: number): boolean {
  return db.prepare(`DELETE FROM chart_reference_lines WHERE id = ?`).run(id).changes > 0;
}
