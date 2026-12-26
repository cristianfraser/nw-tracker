import { expandYearMonthsInclusive } from "./calendarMonth.js";
import { roundToCurrency } from "./displayUnits.js";
import type {
  CcBillingDetailMonthRow,
  CcBillingDetailStatementRow,
  CcFacturacionBarParts,
} from "./ccBillingViews.js";

// ─── Historial chart ──────────────────────────────────────────────────────────

/**
 * One facturación's bar, stacked, in the card's billing frame (`cardBillingCurrency`): every stream's
 * cuotas, the rest of the frame stream's facturado (its facturado less its own cuotas) and the other
 * streams' facturado less their cuotas, valued in the frame. The three add up to the facturación's
 * total, whatever stream a cuota plan is in (docs/history/card-statement-streams-plan.md §B).
 */
export type CcFacturadoBarSegments = {
  /** «Billed (cuotas)»: every stream's cuotas in the frame — a future month's, what the plans will bill. */
  facturado_cuotas: number | null;
  /**
   * «Billed»: the frame stream's facturado minus its own cuotas — únicos and the bank's charges, net
   * of notas de crédito (negative when the credits outweigh them). Null until something is billed.
   */
  facturado_rest: number | null;
  /** «Billed in other currencies»: the other streams' facturado less their cuotas, in the frame… */
  other_streams_total: number | null;
  /** …and each stream's amount in its currency, for the tooltip (null: nothing billed in another stream). */
  other_streams: CcStreamBarAmount[] | null;
  /** Σ of the three frame segments — the tooltip's total. */
  facturado_total: number | null;
  /** A statement of the month is not on file: no bar, or a group's without that card's bill. */
  facturado_incomplete?: true;
};

export type CcHistorialChartPoint = CcFacturadoBarSegments & {
  month: string;
  cupo_en_cuotas: number | null;
  balance_total: number | null;
};

/** A card's facturación bar on that card's close date — the day-period historial's bars. */
export type CcFacturacionBarPoint = CcFacturadoBarSegments & { as_of_date: string };

/** One other stream's amount in a bar, in its currency. */
export type CcStreamBarAmount = { currency: string; amount: number };

export const NO_BAR: CcFacturadoBarSegments = {
  facturado_cuotas: null,
  facturado_rest: null,
  other_streams_total: null,
  other_streams: null,
  facturado_total: null,
};

/** The bar of a month whose bill is unknown: a statement of it is not on file. */
export const UNKNOWN_BAR: CcFacturadoBarSegments = { ...NO_BAR, facturado_incomplete: true };

function sumNullable(a: number | null, b: number | null): number | null {
  if (a == null && b == null) return null;
  return (a ?? 0) + (b ?? 0);
}

/** Two bars' other-stream amounts, summed per currency (null when neither billed in another stream). */
function sumStreamAmounts(
  a: readonly CcStreamBarAmount[] | null,
  b: readonly CcStreamBarAmount[] | null
): CcStreamBarAmount[] | null {
  if (a == null && b == null) return null;
  const out = (a ?? []).map((f) => ({ ...f }));
  for (const f of b ?? []) {
    const hit = out.find((o) => o.currency === f.currency);
    // Each currency's amounts to its coin: cents summed carry float noise.
    if (hit) hit.amount = roundToCurrency(hit.amount + f.amount, f.currency);
    else out.push({ ...f });
  }
  return out;
}

/** A facturación's other streams as a bar's two fields (the streams that billed something, less their cuotas). */
function otherStreamBarFields(
  parts: Pick<CcFacturacionBarParts, "others">
): Pick<CcFacturadoBarSegments, "other_streams_total" | "other_streams"> {
  const billed = parts.others.filter((f) => f.amount != null || f.billing_amount != null);
  if (billed.length === 0) return { other_streams_total: null, other_streams: null };
  const frameParts = billed.map((f) => f.billing_amount).filter((v): v is number => v != null);
  const amounts = billed.filter((f) => f.amount != null).map((f) => ({ currency: f.currency, amount: f.amount! }));
  return {
    other_streams_total: frameParts.length > 0 ? frameParts.reduce((s, v) => s + v, 0) : null,
    other_streams: amounts.length > 0 ? amounts : null,
  };
}

function withTotal(s: Omit<CcFacturadoBarSegments, "facturado_total">): CcFacturadoBarSegments {
  const parts = [s.facturado_cuotas, s.facturado_rest, s.other_streams_total].filter(
    (v): v is number => v != null
  );
  return { ...s, facturado_total: parts.length > 0 ? parts.reduce((a, b) => a + b, 0) : null };
}

function sumBars(a: CcFacturadoBarSegments | undefined, b: CcFacturadoBarSegments): CcFacturadoBarSegments {
  return {
    ...withTotal({
      facturado_cuotas: sumNullable(a?.facturado_cuotas ?? null, b.facturado_cuotas),
      facturado_rest: sumNullable(a?.facturado_rest ?? null, b.facturado_rest),
      other_streams_total: sumNullable(a?.other_streams_total ?? null, b.other_streams_total),
      other_streams: sumStreamAmounts(a?.other_streams ?? null, b.other_streams),
    }),
    ...(a?.facturado_incomplete || b.facturado_incomplete ? { facturado_incomplete: true as const } : {}),
  };
}

type HistMonthPoint = {
  month: string;
  remaining_balance: number;
  installment_payments: number;
  ledger_remaining_installments?: number;
};

function cupoFromHistPoint(h: HistMonthPoint): number | null {
  const cupo = h.ledger_remaining_installments ?? h.remaining_balance;
  return cupo != null && Number.isFinite(cupo) ? cupo : null;
}

function histHasProjectedInstallmentData(h: HistMonthPoint): boolean {
  const cupo = cupoFromHistPoint(h);
  return h.installment_payments > 0 || (cupo != null && cupo > 0);
}

function collectHistorialBaseMonths(
  hist: HistMonthPoint[],
  detalle: readonly CcBillingDetailStatementRow[] | undefined
): string[] {
  const months = new Set<string>();
  for (const d of detalle ?? []) months.add(d.billing_month);

  const lastDetalleYm =
    detalle && detalle.length > 0
      ? [...detalle].sort((a, b) => b.billing_month.localeCompare(a.billing_month))[0]!.billing_month
      : null;

  // Extend into projected future months from the ledger plan
  let maxProjectedYm: string | null = null;
  for (const h of hist) {
    if (lastDetalleYm != null && h.month.localeCompare(lastDetalleYm) <= 0) continue;
    if (!histHasProjectedInstallmentData(h)) continue;
    if (maxProjectedYm == null || h.month.localeCompare(maxProjectedYm) > 0) maxProjectedYm = h.month;
  }
  if (maxProjectedYm != null) {
    for (const h of hist) {
      if (lastDetalleYm != null && h.month.localeCompare(lastDetalleYm) <= 0) continue;
      if (h.month.localeCompare(maxProjectedYm) > 0) continue;
      if (histHasProjectedInstallmentData(h)) months.add(h.month);
    }
  }

  // Fallback: no detalle at all — use the hist data directly
  if (months.size === 0) {
    for (const h of hist) {
      if (histHasProjectedInstallmentData(h)) months.add(h.month);
    }
  }

  return [...months].sort((a, b) => a.localeCompare(b));
}

/**
 * One card's bar for a month, in its billing frame. A facturación splits into every stream's cuotas
 * (`cuota_a_pagar`, the plan schedules — the statements' billed cuotas), the rest of the frame
 * stream's facturado (less its own cuotas) and the other streams' (less theirs); a month the plan
 * only projects carries just what it will bill.
 */
function barForMonth(
  month: string,
  fact: CcFacturacionBarParts | undefined,
  detalle: CcBillingDetailStatementRow | undefined,
  hist: HistMonthPoint | undefined
): CcFacturadoBarSegments {
  if (fact) {
    // The frame's statement is not on file: the month's bill is unknown, and a bar of the other
    // streams alone would read as all of it.
    if (fact.unknown) {
      if (fact.facturado_total != null) throw new Error(`Historial ${month}: a total of ${fact.facturado_total} without the frame's statement`);
      return UNKNOWN_BAR;
    }
    return withTotal({
      facturado_cuotas: fact.cuotas,
      facturado_rest: fact.frame_facturado != null ? fact.frame_facturado - (fact.frame_cuotas ?? 0) : null,
      ...otherStreamBarFields(fact),
    });
  }
  if (detalle?.total_facturado != null) {
    // Billing detail knows the month but facturaciones do not: an open month no line has landed
    // in yet (no statement, no bucket). With no lines there is nothing in another stream — its
    // facturado is the open-month estimate, the plan's cuotas plus any bucket únicos, all frame.
    const cuotas = detalle.cuota_a_pagar_next_mes > 0 ? detalle.cuota_a_pagar_next_mes : null;
    return withTotal({
      facturado_cuotas: cuotas,
      facturado_rest: detalle.total_facturado - (cuotas ?? 0),
      other_streams_total: null,
      other_streams: null,
    });
  }
  const planned = detalle?.cuota_a_pagar_next_mes ?? hist?.installment_payments ?? 0;
  return planned > 0
    ? withTotal({
        facturado_cuotas: planned,
        facturado_rest: null,
        other_streams_total: null,
        other_streams: null,
      })
    : NO_BAR;
}

function barOf(p: CcFacturadoBarSegments): CcFacturadoBarSegments {
  return {
    facturado_cuotas: p.facturado_cuotas,
    facturado_rest: p.facturado_rest,
    other_streams_total: p.other_streams_total,
    other_streams: p.other_streams,
    facturado_total: p.facturado_total,
    ...(p.facturado_incomplete ? { facturado_incomplete: true as const } : {}),
  };
}

/**
 * The historial's two lines on a month's last day (today for the current month), in the card's
 * billing frame (a group's: the display unit its ledger is merged in).
 */
export type CcHistorialMonthLines = { balance: number | null; plan_debt: number | null };

export type CcHistorialChartOptions = {
  /**
   * Both lines per chart month, read from the daily data (ascending months in; null = no data,
   * keep the billing frame): «saldo total» and «deuda en cuotas» on the month's last day, today
   * for the current month (`ccHistorialLinesAtMonthEndsFrame`), so the monthly chart shows what the
   * daily chart shows on that day. Called once, for every month the chart draws; the response
   * assembly keeps the map it returns and overlays the detalle table's month frame from it
   * ({@link overlayBillingDetailMonthLines}), so the table and the chart read one sample. The
   * bundle's rows keep the STATEMENT frame — a closed month's billed cuotas ride inside its
   * facturado, facturado + cupo = balance — while these lines are the PAYMENT frame, where a
   * cycle's cuotas stay until that facturación is paid.
   */
  linesForMonths?: (months: readonly string[]) => ReadonlyMap<string, CcHistorialMonthLines> | null;
  /**
   * A group's member cards' own series: the group's bar for a month is the Σ of its cards' bars,
   * never split again from merged facturaciones — a month one card has billed (or opened) while
   * another only projects its plan has no merged facturación carrying the second card's cuotas.
   */
  memberSeries?: readonly (readonly CcHistorialChartPoint[])[];
};

/**
 * Dense historial chart series for the CC installment history chart.
 * Every interior month between min and max is included (null values for
 * missing data so the chart X-axis is continuous).
 */
export function buildCcHistorialChartSeries(
  hist: HistMonthPoint[],
  detalle: readonly CcBillingDetailStatementRow[] | undefined,
  /** Each facturación's bar parts (`servedFacturaciones`); a group's merged rows read only their totals (its bars are its members'). */
  facturaciones: readonly CcFacturacionBarParts[] | undefined,
  opts?: CcHistorialChartOptions
): CcHistorialChartPoint[] {
  const histByMonth = new Map(hist.map((h) => [h.month, h] as const));
  const detalleByMonth = new Map((detalle ?? []).map((d) => [d.billing_month, d] as const));
  const facturacionByMonth = new Map((facturaciones ?? []).map((f) => [f.billing_month, f] as const));

  const sparseMonths = collectHistorialBaseMonths(hist, detalle);
  if (sparseMonths.length === 0) return [];

  // Fill every interior month so the chart axis has no gaps
  const minYm = sparseMonths[0]!;
  const maxYm = sparseMonths[sparseMonths.length - 1]!;
  const allMonths = expandYearMonthsInclusive(minYm, maxYm);
  const linesByMonth = opts?.linesForMonths?.(allMonths) ?? null;

  let memberBarByMonth: Map<string, CcFacturadoBarSegments> | null = null;
  if (opts?.memberSeries) {
    memberBarByMonth = new Map();
    for (const series of opts.memberSeries) {
      for (const p of series) {
        if (p.facturado_total == null && !p.facturado_incomplete) continue;
        memberBarByMonth.set(p.month, sumBars(memberBarByMonth.get(p.month), p));
      }
    }
    const inRange = new Set(allMonths);
    for (const month of memberBarByMonth.keys()) {
      if (!inRange.has(month)) {
        throw new Error(`Historial: a member card's ${month} bar lies outside the group's months ${minYm}..${maxYm}`);
      }
    }
  }

  return allMonths.map((month) => {
    const d = detalleByMonth.get(month);
    const h = histByMonth.get(month);
    const fact = facturacionByMonth.get(month);
    const facturadoTotal = fact ? (fact.facturado_total ?? fact.streams_total) : null;
    // Billing frame: pairs with facturado for a month with no detail row's balance.
    const billingCupo = d?.cupo_statement ?? (h != null ? cupoFromHistPoint(h) : null);
    const lines = linesByMonth?.get(month);
    const cupo = linesByMonth != null ? (lines?.plan_debt ?? null) : billingCupo;
    let balance_total = linesByMonth != null ? (lines?.balance ?? null) : (d?.balance_statement ?? null);
    if (linesByMonth == null && balance_total == null && billingCupo != null) {
      balance_total = (facturadoTotal ?? 0) + billingCupo;
    }
    const bar = memberBarByMonth
      ? (memberBarByMonth.get(month) ?? NO_BAR)
      : barForMonth(month, fact, d, h);
    return {
      month,
      ...bar,
      cupo_en_cuotas: cupo,
      balance_total,
    };
  });
}

/**
 * The detalle table's MONTH frame: each row's «deuda en cuotas» / «balance total» read from the
 * same lines map the historial chart was drawn from (`linesForMonths`'s one result), so a table
 * row equals the chart point of its month by construction. Null in both when the sampler had no
 * data at all (`lines` null) or none for that month; a month the map was never asked about is a
 * contract violation (the sampler covers every month the chart draws, and the chart draws every
 * detalle month) and throws. Only here does a row gain the two month-frame fields — the bundle's
 * rows stay statement-framed so nothing the bundle build reaches can read them.
 */
export function overlayBillingDetailMonthLines(
  rows: readonly CcBillingDetailStatementRow[],
  lines: ReadonlyMap<string, CcHistorialMonthLines> | null
): CcBillingDetailMonthRow[] {
  return rows.map((row) => {
    const l = lines?.get(row.billing_month);
    if (lines != null && l == null) {
      throw new Error(`Detalle ${row.billing_month}: the historial lines were not sampled for that month`);
    }
    return {
      ...row,
      cupo_en_cuotas: l?.plan_debt ?? null,
      balance_total: l?.balance ?? null,
    };
  });
}

/**
 * The day-period historial's bars: one stack per billing month, as the monthly chart draws it
 * (a group's bar is the Σ of its cards' own bars), dated on the LATEST close among the cards
 * that billed that month — ·3333 closes ~the 24th and ·6666 ~the 26th, and two thin stacks two
 * days apart read as two facturaciones. A card with no bar in a month lends neither pesos nor a
 * date, so a card the plan only projects there cannot move a billed month's stack onto its
 * estimated close; one whose bill is unknown only marks the others' stack incomplete. The same per-card monthly series feeds the monthly bars, so a facturación
 * reads the same numbers in both grains; a card alone keeps its own closes.
 */
export function facturacionBarsOnMonthCloseDates(
  cards: readonly {
    points: readonly CcHistorialChartPoint[];
    closeIsoForMonth: (billingMonth: string) => string;
  }[]
): CcFacturacionBarPoint[] {
  const byMonth = new Map<string, { close: string; bar: CcFacturadoBarSegments }>();
  for (const card of cards) {
    for (const p of card.points) {
      if (p.facturado_total == null) continue;
      const close = card.closeIsoForMonth(p.month);
      const prev = byMonth.get(p.month);
      byMonth.set(p.month, {
        close: prev && prev.close > close ? prev.close : close,
        bar: prev ? sumBars(prev.bar, p) : barOf(p),
      });
    }
  }
  for (const card of cards) {
    for (const p of card.points) {
      const month = byMonth.get(p.month);
      if (p.facturado_incomplete && month) month.bar = { ...month.bar, facturado_incomplete: true };
    }
  }
  // Two months on one day would be one row to the client's day index; keep them summed.
  const byDate = new Map<string, CcFacturadoBarSegments>();
  for (const { close, bar } of byMonth.values()) {
    byDate.set(close, sumBars(byDate.get(close), bar));
  }
  return [...byDate.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([as_of_date, bar]) => ({ as_of_date, ...bar }));
}

// ─── Daily installment-debt series ────────────────────────────────────────────

/** A signed plan-debt event in the card's billing frame (plans are contracts in the frame). */
export type CcPlanDebtEvent = { iso: string; amount: number };

/**
 * Plan debt («deuda en cuotas») per calendar day from signed events, in the card's billing
 * `frame`: +full contract value on each purchase date (cupo consumed at purchase), −the
 * facturación's billed cuotas on their pay-by date (cuotas leave the debt when paid, not at the
 * close that bills them). Null before the first event (line not drawn); clamped at 0 — tiny
 * end-of-schedule residue from interest rounding must not draw a negative debt. Each day to the
 * frame's coin.
 */
export function buildCcInstallmentDebtDailySeries(
  datesAsc: readonly string[],
  events: readonly CcPlanDebtEvent[],
  frame: string
): (number | null)[] {
  const sorted = [...events].sort((a, b) => a.iso.localeCompare(b.iso));
  const firstIso = sorted[0]?.iso ?? null;
  let i = 0;
  let cum = 0;
  return datesAsc.map((d) => {
    while (i < sorted.length && sorted[i]!.iso <= d) {
      cum += sorted[i]!.amount;
      i++;
    }
    if (firstIso == null || d < firstIso) return null;
    return Math.max(0, roundToCurrency(cum, frame));
  });
}
