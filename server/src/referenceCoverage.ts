import type { StatementGapSpanDto } from "nw-tracker-contracts/dto/creditCard";
import { cardStatementGapSpans } from "./cards/cardStatementGaps.js";
import type { ProportionalSeriesBlock, ProportionalSeriesLineMeta } from "./proportionalSeries.js";

/**
 * Coverage of the liabilities by the chart host's reference lines (Pasivos: «Disponible» and
 * «Disponible total»): each reference value ÷ the total owed on the same date — every liability
 * account on the page, the mortgage balance plus the cards' owed-on-date — as a fraction (1 = the
 * money would clear every debt). A date without positive debt has no coverage (null): before the
 * first loan, or once everything is paid off.
 *
 * Shaped like the proportional blocks (`dates` + `series[].values`) so the monthly and daily
 * payloads carry the same thing and the client draws it the same way at every grain.
 */
export type CoverageInputLine = ProportionalSeriesLineMeta & { values: readonly (number | null)[] };

export function buildReferenceCoverage(
  dates: readonly string[],
  liabilities: readonly (number | null)[],
  references: readonly CoverageInputLine[]
): ProportionalSeriesBlock | null {
  if (liabilities.length !== dates.length) {
    throw new Error(`reference coverage: ${liabilities.length} liability values for ${dates.length} dates`);
  }
  const series = references.map((ref) => {
    if (ref.values.length !== dates.length) {
      throw new Error(`reference coverage: ${ref.dataKey} has ${ref.values.length} values for ${dates.length} dates`);
    }
    const { values, ...meta } = ref;
    return {
      ...meta,
      dataKey: `coverage:${ref.dataKey}`,
      values: dates.map((_, i) => {
        const owed = liabilities[i];
        const v = values[i];
        if (owed == null || !(owed > 0) || v == null || !Number.isFinite(v)) return null;
        return v / owed;
      }),
    };
  });
  if (!series.some((s) => s.values.some((v) => v != null))) return null;
  return { dates: [...dates], series };
}

/**
 * The coverage chart's amount view, on the coverage block's dates: the total owed (what the
 * dashed 100% line stands for), the page's debt buckets that add up to it (mortgage, cards),
 * and the reference lines as money. Everything in the payload's unit.
 */
export type CoverageAmountsBlock = {
  dates: string[];
  /** Total owed per date; null where no liability account has a value. */
  owed: (number | null)[];
  /** The debt buckets, in page order; they sum to `owed`. */
  debts: (ProportionalSeriesLineMeta & { values: (number | null)[] })[];
  references: (ProportionalSeriesLineMeta & { values: (number | null)[] })[];
};

export function buildCoverageAmounts(
  dates: readonly string[],
  liabilities: readonly (number | null)[],
  debts: readonly CoverageInputLine[],
  references: readonly CoverageInputLine[]
): CoverageAmountsBlock {
  for (const line of [...debts, ...references]) {
    if (line.values.length !== dates.length) {
      throw new Error(`coverage amounts: ${line.dataKey} has ${line.values.length} values for ${dates.length} dates`);
    }
  }
  if (liabilities.length !== dates.length) {
    throw new Error(`coverage amounts: ${liabilities.length} liability values for ${dates.length} dates`);
  }
  const parts = sumAlignedValues(
    debts.map((b) => b.values),
    dates.length
  );
  dates.forEach((d, i) => {
    const owed = liabilities[i] ?? null;
    const sum = parts[i] ?? null;
    const differ =
      owed == null || sum == null ? owed !== sum : Math.abs(owed - sum) > 1e-6 * Math.max(1, Math.abs(owed));
    if (differ) throw new Error(`coverage amounts: the debt buckets sum to ${sum} on ${d}, the liabilities to ${owed}`);
  });
  const finite = (v: number | null) => (v != null && Number.isFinite(v) ? v : null);
  return {
    dates: [...dates],
    owed: liabilities.map(finite),
    debts: debts.map(({ values, ...meta }) => ({ ...meta, values: values.map(finite) })),
    references: references.map(({ values, ...meta }) => ({ ...meta, values: values.map(finite) })),
  };
}

/** The days the total owed lacks the debt of one of `liabilityIds`, a card with statements missing; empty when there is none. */
export function referenceCoverageGaps(liabilityIds: readonly number[]): { reference_coverage_gaps?: StatementGapSpanDto[] } {
  const spans = cardStatementGapSpans(liabilityIds);
  return spans.length > 0 ? { reference_coverage_gaps: spans } : {};
}

/** Σ of the given keys per row; null on a row where none of them has a number. */
export function sumKeysPerRow(
  rows: readonly Record<string, unknown>[],
  keys: readonly string[]
): (number | null)[] {
  return rows.map((row) => {
    let sum = 0;
    let any = false;
    for (const k of keys) {
      const v = row[k];
      if (typeof v === "number" && Number.isFinite(v)) {
        sum += v;
        any = true;
      }
    }
    return any ? sum : null;
  });
}

/** Index-aligned Σ of several value arrays; null where none of them has a number. */
export function sumAlignedValues(arrays: readonly (readonly (number | null)[])[], length: number): (number | null)[] {
  return Array.from({ length }, (_, i) => {
    let sum = 0;
    let any = false;
    for (const a of arrays) {
      const v = a[i];
      if (v != null && Number.isFinite(v)) {
        sum += v;
        any = true;
      }
    }
    return any ? sum : null;
  });
}
